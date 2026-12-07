/**
 * addHostStorage.js - Mounts the cloud's shared storage (NAS or iSCSI SAN) on a host at /kloudust/shared
 *                     and moves the host's shared resources (disks, metadata, snapshots, catalog,
 *                     recyclebin) onto it. Running VMs are moved live, nothing is stopped.
 *                     All hosts must mount the same storage. iSCSI hosts share the one disk through
 *                     the OCFS2 cluster filesystem, which needs every iSCSI host to know every other.
 *
 * Params - 0 - hostname, 1 - storage type (nfs, cifs or iscsi), 2 - storage server IP or DNS,
 *  3 - NFS export path, CIFS share name or iSCSI target IQN, 4 - CIFS user ID or iSCSI CHAP user ID,
 *  5 - CIFS or iSCSI CHAP password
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

    const [hostname, type, address, path, userid, password] = [...params];
    const hostInfo = await dbAbstractor.getHostEntry(hostname);
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Bad hostname or host not found"); return CMD_CONSTANTS.FALSE_RESULT();}

    const storage = exports.normalizeStorage(type, address, path, userid, password);
    const error = exports.validateStorage(storage);
    if (error) {params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);}

    return exports.addStorageToHost(hostname, hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey,
        hostInfo.port, storage, params.consoleHandlers);
}

/** @return The storage object with trimmed fields and a lowercase type */
exports.normalizeStorage = (type, address, path, userid, password) => ({type: (type||"").trim().toLowerCase(),
    address: (address||"").trim(), path: (path||"").trim(), userid: (userid||"").trim(), password: password||""});

/**
 * Validates the storage details, they end up inside a shell script on the host so only safe characters are allowed.
 * The password is passed base64 encoded, so it can contain anything.
 * @return An error message, or undefined if the storage is valid
 */
exports.validateStorage = ({type, address, path, userid}) => {
    if (!["nfs", "cifs", "iscsi"].includes(type)) return "Storage type must be nfs, cifs or iscsi.";
    if (!/^[A-Za-z0-9.\-]+$/.test(address)) return "Bad storage server address, use an IPv4 address or a DNS name.";
    if (type == "iscsi" ? !/^(iqn|eui|naa)\.[A-Za-z0-9.:\-]+$/.test(path) : !/^[A-Za-z0-9._\/\-]+$/.test(path))
        return "Bad storage path, share name or iSCSI target IQN.";
    if (type == "cifs" && !/^[A-Za-z0-9._@\-]+$/.test(userid)) return "CIFS storage needs a valid user ID.";
    if (type == "iscsi" && userid && !/^[A-Za-z0-9._@\-]+$/.test(userid)) return "Bad iSCSI CHAP user ID.";
}

/**
 * Runs the shared storage setup script on the given host and saves the storage to the DB
 * @param {object} agent_config Optional, the agent to run it through, addHost passes the one it just set up
 * @return The xforge results
 */
exports.addStorageToHost = async (hostname, hostaddress, rootid, rootpw, hostkey, port, storage, consoleHandlers, agent_config) => {
    const node = storage.type == "iscsi" ? await _joinOCFS2Cluster(hostname, hostaddress, rootid, rootpw, hostkey, port, consoleHandlers, agent_config) : {};
    if (!node) return CMD_CONSTANTS.FALSE_RESULT();

    const results = await _setupSharedStorage(hostaddress, rootid, rootpw, hostkey, port, storage, node.nodes, consoleHandlers, agent_config);
    if (!results.result) return results;

    const storageSize = parseInt((results.stdout.match(/KD_SHARED_STORAGE_SIZE=(\d+)/)||[])[1]);   // printed by the script
    if (!await dbAbstractor.addHostStorageToDB(hostname, storage.type, storage.address, storage.path, storage.userid, storage.password, storageSize,
            node.nodenum, node.nodename)) {
        consoleHandlers.LOGERROR(`Shared storage is mounted on ${hostname} but the database update failed.`);
        return {...results, result: false};
    }
    return results;
}

/**
 * Every OCFS2 host must know every other one before it mounts the disk. Gives this host a node number and adds
 * it to the cluster of the other iSCSI hosts, setupSharedStorage.sh is safe to re-run on them.
 * @return {nodenum, nodename, nodes} - this host's OCFS2 node number and system name, and every iSCSI host as
 *         number:name:IP,... for setupSharedStorage.sh, or null on errors
 */
async function _joinOCFS2Cluster(hostname, hostaddress, rootid, rootpw, hostkey, port, consoleHandlers, agent_config) {
    const _error = message => {consoleHandlers.LOGERROR(message); return null;}
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(hostaddress)) return _error(`OCFS2 needs hosts added by IPv4 address, ${hostname} is at ${hostaddress}.`);

    const nameResults = await _runScript(hostaddress, rootid, rootpw, hostkey, port, "getNativeHostName.sh", [], consoleHandlers, agent_config);
    const nodename = ((nameResults.stdout||"").match(/^KD_NATIVE_HOST_NAME=([A-Za-z0-9.\-]+)$/m)||[])[1];
    if (!nameResults.result || !nodename) return _error(`Unable to read the system name of ${hostname}, OCFS2 knows hosts by it.`);

    const nodes = await dbAbstractor.getISCSIStorageNodes();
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
        storage.userid||"", Buffer.from(storage.password||"").toString("base64"), ocfs2Nodes||""], consoleHandlers, agent_config);

const _runScript = (hostaddress, rootid, rootpw, hostkey, port, script, scriptParams, consoleHandlers, agent_config) => xforge({
    colors: KLOUD_CONSTANTS.COLORED_OUT,
    file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
    console: consoleHandlers,
    agent_config,
    other: [hostaddress, rootid, rootpw, hostkey, port, `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/${script}`, ...scriptParams]
});
