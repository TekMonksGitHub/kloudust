/**
 * addHostStorage.js - Mounts a shared storage (NAS or iSCSI SAN) on a host at /kloudust/shared
 *                     and moves the host's shared resources (disks, metadata, snapshots, catalog,
 *                     recyclebin) onto it. Running VMs are moved live, nothing is stopped.
 *                     The storage must be added to the cloud first, see addSharedStorage.js, hosts
 *                     on the same storage share its ID. iSCSI hosts share the one disk through the
 *                     OCFS2 cluster filesystem, which needs every host on that storage to know every other.
 *
 * Params - 0 - hostname, 1 - shared storage ID
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Mounts the shared storage on the given host
 * @param {array} params The incoming params, see above
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [hostname, storageid] = [...params];
    const hostInfo = await dbAbstractor.getHostEntry(hostname);
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Bad hostname or host not found"); return CMD_CONSTANTS.FALSE_RESULT();}

    const storage = await dbAbstractor.getSharedStorage((storageid||"").trim());
    if (!storage) {
        const error = `Shared storage ${storageid} not found, add it first with Add shared storage.`;
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    const hostStorage = await dbAbstractor.getHostStorage(hostname);
    if (hostStorage && hostStorage.id != storage.id) {
        const error = `Host ${hostname} already uses shared storage ${hostStorage.id}.`;
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    const result = await exports.addStorageToHost(hostname, hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey,
        hostInfo.port, storage, params.consoleHandlers);
    return CMD_CONSTANTS.RESULT_WITH_METADATA(result, `Shared storage ${storage.id} added to host ${hostname}`);
}

/**
 * Runs the shared storage setup script on the given host and saves the host's storage to the DB
 * @param {object} storage The shared storage, from dbAbstractor.getSharedStorage
 * @param {object} agent_config Optional, the agent to run it through, addHost passes the one it just set up
 * @return The xforge results
 */
exports.addStorageToHost = async (hostname, hostaddress, rootid, rootpw, hostkey, port, storage, consoleHandlers, agent_config) => {
    const addStorage = _ => _addStorageToHost(hostname, hostaddress, rootid, rootpw, hostkey, port, storage, consoleHandlers, agent_config);
    if (storage.type != "iscsi") return addStorage();

    // hosts joining the same OCFS2 cluster at once would pick the same node number, so one joins at a time. The claim is
    // held until the host is saved with its node number, the next one to join picks its number from there.
    const joiningHost = await dbAbstractor.claimSharedStorageJoin(storage.id, hostname);
    if ((joiningHost||"").toLowerCase() != hostname.toLowerCase()) {
        const error = joiningHost ? `Host ${joiningHost} is joining shared storage ${storage.id} now, add ${hostname} when it finishes.` :
            "Database error in claiming the shared storage.";
        consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }
    try { return await addStorage(); } finally { await dbAbstractor.releaseSharedStorageJoin(storage.id, hostname); }
}

/** Runs the shared storage setup script on the given host and saves the host's storage to the DB, see addStorageToHost */
async function _addStorageToHost(hostname, hostaddress, rootid, rootpw, hostkey, port, storage, consoleHandlers, agent_config) {
    const node = storage.type == "iscsi" ? await _joinOCFS2Cluster(hostname, hostaddress, rootid, rootpw, hostkey, port, storage.id,
        consoleHandlers, agent_config) : {};
    if (!node) return CMD_CONSTANTS.FALSE_RESULT();

    const results = await _setupSharedStorage(hostaddress, rootid, rootpw, hostkey, port, storage, node.nodes, consoleHandlers, agent_config);
    if (!results.result) return results;

    const storageSize = parseInt((results.stdout.match(/KD_SHARED_STORAGE_SIZE=(\d+)/)||[])[1]);   // printed by the script
    if (!await dbAbstractor.addHostStorageToDB(hostname, storage.id, storageSize, node.nodenum, node.nodename)) {
        consoleHandlers.LOGERROR(`Shared storage is mounted on ${hostname} but the database update failed.`);
        return {...results, result: false};
    }
    return results;
}

/**
 * Every OCFS2 host must know every other one before it mounts the disk. Gives this host a node number and adds
 * it to the cluster of the other hosts on the same iSCSI storage, setupSharedStorage.sh is safe to re-run on them.
 * @return {nodenum, nodename, nodes} - this host's OCFS2 node number and system name, and every host on the storage as
 *         number:name:IP,... for setupSharedStorage.sh, or null on errors
 */
async function _joinOCFS2Cluster(hostname, hostaddress, rootid, rootpw, hostkey, port, storageid, consoleHandlers, agent_config) {
    const _error = message => {consoleHandlers.LOGERROR(message); return null;}
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(hostaddress)) return _error(`OCFS2 needs hosts added by IPv4 address, ${hostname} is at ${hostaddress}.`);

    const nameResults = await _runScript(hostaddress, rootid, rootpw, hostkey, port, "getNativeHostName.sh", [], consoleHandlers, agent_config);
    const nodename = ((nameResults.stdout||"").match(/^KD_NATIVE_HOST_NAME=([A-Za-z0-9.\-]+)$/m)||[])[1];
    if (!nameResults.result || !nodename) return _error(`Unable to read the system name of ${hostname}, OCFS2 knows hosts by it.`);

    const nodes = await dbAbstractor.getISCSIStorageNodes(storageid);
    if (!nodes) return _error("Unable to read the iSCSI hosts from the database.");
    const others = nodes.filter(node => node.hostname.toLowerCase() != hostname.toLowerCase()), self = nodes.find(node => !others.includes(node));
    const sameName = others.find(node => node.nodename == nodename);
    if (sameName) return _error(`${hostname} and ${sameName.hostname} have the same system name ${nodename}, OCFS2 needs unique names.`);
    // shortcut: a deleted host's number is reused when it was the highest, the other hosts then need o2cb restarted
    // (setupSharedStorage.sh says so). Upgrade to a stored counter if iSCSI hosts get deleted and re-added often.
    const nodenum = self ? self.nodenum : Math.max(-1, ...others.map(node => node.nodenum)) + 1;
    const nodeList = [...others, {nodenum, nodename, hostaddress}].map(node => `${node.nodenum}:${node.nodename}:${node.hostaddress}`).join(",");

    for (const other of others) {
        const otherHost = await dbAbstractor.getHostEntry(other.hostname), otherStorage = await dbAbstractor.getHostStorage(other.hostname);
        if (!otherHost || !otherStorage) return _error(`Unable to read the iSCSI host ${other.hostname} from the database.`);
        consoleHandlers.LOGINFO(`Adding ${hostname} to the OCFS2 cluster on ${other.hostname}`);
        const results = await _setupSharedStorage(otherHost.hostaddress, otherHost.rootid, otherHost.rootpw, otherHost.hostkey,
            otherHost.port, otherStorage, nodeList, consoleHandlers);
        if (!results.result) return _error(`Unable to add ${hostname} to the OCFS2 cluster on ${other.hostname}, fix it and add the storage to ${hostname} again.`);
    }
    return {nodenum, nodename, nodes: nodeList};
}

const _setupSharedStorage = (hostaddress, rootid, rootpw, hostkey, port, storage, ocfs2Nodes, consoleHandlers, agent_config) =>
    _runScript(hostaddress, rootid, rootpw, hostkey, port, "setupSharedStorage.sh", [storage.type, storage.address, storage.path,
        storage.userid||"", Buffer.from(storage.password||"").toString("base64"), ocfs2Nodes||"", storage.id], consoleHandlers, agent_config);

const _runScript = (hostaddress, rootid, rootpw, hostkey, port, script, scriptParams, consoleHandlers, agent_config) => xforge({
    colors: KLOUD_CONSTANTS.COLORED_OUT,
    file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
    console: consoleHandlers,
    agent_config,
    other: [hostaddress, rootid, rootpw, hostkey, port, `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/${script}`, ...scriptParams]
});
