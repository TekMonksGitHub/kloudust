/** 
 * addHost.js - Initializes the host machine to become a Kloudust hypervisor and adds 
 *              it to the Kloudust catalog. Will assign a random SSH port to the host.
 *              This command also reboots the host on success, so the host won't be 
 *              available for a while after the successful execution of this command.
 * 
 * Params - 0 - hostname, 1 - hostip, 2 - OS type, 3 - login admin ID,
 *  4 - login ID password, 5 - hostkey ssh-ed25519 in md5 fingerprint format, 6 - ssh port,
 *  7 - physical cores, 8 - memory in bytes, 9 - disk in bytes, 10 - network
 *  speed in bytes per second, 11 - processor in Vendor:ProcessorFamily:Model format, 
 *  12 - processor architecture,  14 - number of sockets, 
 *  14 - optional - if set to nochange the host password is not changed
 *  15 - optional - encrypt inter-host traffic, 16 - optional - ID of the shared storage to add the host to,
 *  see addSharedStorage.js, empty or none for no shared storage
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */
const cryptoMod = require("crypto");
const cpumodels = require(`${KLOUD_CONSTANTS.LIBDIR}/cpumodels.js`);
const vnet = require(`${KLOUD_CONSTANTS.LIBDIR}/vnet.js`);
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const xforge_module = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const addHostStorage = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/addHostStorage.js`);

/**
 * Initializes and adds the given machine to become a Kloudust hypervisor
 * @param {array} params The incoming params - must be - type (centos8 only for now), ip, user id (must have root access), password, ssh hostkey
 *                        params.consoleHandlers - Function of the format function(LOGINFO, LOGWARN, LOGERROR) to 
 *                        handle streaming consoles
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [hostname, hostip, ostype, adminid, adminpass, hostsshkey, oldsshport_raw, cores, memory, disk, netspeed, 
        processor, processorarchitecture, sockets, nochangepassword="", encrypt_inter_host_traffic=false, storageid=""] = [...params];
    const oldsshport = oldsshport_raw && oldsshport_raw.trim() != "" ? oldsshport_raw : 22;
    const newsshport = Math.floor(Math.random() * (KLOUD_CONSTANTS.CONF.SSH_RANGE.MAX - KLOUD_CONSTANTS.CONF.SSH_RANGE.MIN + 1) + KLOUD_CONSTANTS.CONF.SSH_RANGE.MIN);

    if ((!KLOUD_CONSTANTS.CONF.HOST_TYPES.includes(ostype.toLowerCase()))) {
        params.consoleHandlers.LOGERROR(`Only ${KLOUD_CONSTANTS.CONF.HOST_TYPES.join(", ")} are supported.`); return CMD_CONSTANTS.FALSE_RESULT();}

    if (await dbAbstractor.getHostEntry(hostname)) {  // check if the host already exists
        const error = `Host with the name ${hostname} exists already. Please delete it first.`;
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    const encryptInterHostTraffic = encrypt_inter_host_traffic.toString().toLowerCase() == "true";
    if (encryptInterHostTraffic && !KLOUD_CONSTANTS.CONF.INTER_HOST_TRAFFIC_PSK) {
        const error = "INTER_HOST_TRAFFIC_PSK must be configured before enabling inter-host traffic encryption.";
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }
    // empty, or "none" from the Add host form, means no shared storage
    const sharedStorageID = storageid.trim().toLowerCase() == "none" ? "" : storageid.trim();
    const storage = sharedStorageID ? await dbAbstractor.getSharedStorage(sharedStorageID) : null;
    if (sharedStorageID && !storage) {
        const error = `Shared storage ${sharedStorageID} not found, add it first with Add shared storage.`;
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    const newPassword = nochangepassword.toLowerCase() == "nochange" ? adminpass : cryptoMod.randomBytes(32).toString("hex");
    const agentconfig = xforge_module.getAgentConfig(hostip, adminid, newPassword, newsshport);
    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT, 
        console: params.consoleHandlers,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        other: [
            hostip, adminid, adminpass, hostsshkey, oldsshport,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/addHost.sh`,
            newPassword, CMD_CONSTANTS.SCRIPT_JSONOUT_SPLITTER, newsshport, agentconfig.port, vnet.KD_DEFAULT_HOST_NETWORK,
            encryptInterHostTraffic, Buffer.from(KLOUD_CONSTANTS.CONF.INTER_HOST_TRAFFIC_PSK||"").toString("base64"),
            storage ? "true" : "false"  // skip addHost.sh's reboot, the storage is set up first
        ],
        agent_config: agentconfig
    }

    const results = await xforge_module.xforge(xforgeArgs);
    if (results.exitCode==0) {
        // try to get the real hardware config from the host itself and override as necessary
        const scriptOutChunks = results.stdout.split(CMD_CONSTANTS.SCRIPT_JSONOUT_SPLITTER);
        let hostConfig = {}; if (scriptOutChunks[1]) try{hostConfig = JSON.parse(scriptOutChunks[1].trim())} catch (err) {
            params.consoleHandlers.LOGERROR(`Unable to detect hardaware config from the host ${hostip}, JSON parsing failed for ${scriptOutChunks[1]}`);
        } else {params.consoleHandlers.LOGWARN(`Unable to detect hardaware config from the host ${hostip}, no JSON out found`);}
        const realCores = parseInt(hostConfig.cores||cores), realMemory = parseInt(hostConfig.memory||memory), 
            realDisk = parseInt(hostConfig.disk||disk), realNetspeed = parseInt(netspeed||hostConfig.netspeed), 
            realProcessor = hostConfig.processor||processor, 
            realProcessorArchitecture = hostConfig.processorarchitecture||processorarchitecture, 
            realSockets = parseInt(hostConfig.sockets||sockets), 
            cpumodel = cpumodels.pickHighestCPUModel(hostConfig.cpuvendor||realProcessor, hostConfig.cpumodels);
        params.consoleHandlers.LOGINFO(`Host ${hostname} CPU model family is ${cpumodel}`);

        if (await dbAbstractor.addHostToDB(hostname, hostip, ostype.toLowerCase(), adminid, newPassword, 
            hostsshkey, newsshport, realCores, realMemory, realDisk, realNetspeed, realProcessor, 
            realProcessorArchitecture, realSockets, encryptInterHostTraffic, cpumodel)) {
            let storageResults = {result: true};
            if (storage) {  // addHost.sh skipped its reboot, mount the storage through the agent that is still running, then reboot
                storageResults = await addHostStorage.addStorageToHost(hostname, hostip, adminid, newPassword, hostsshkey,
                    newsshport, storage, params.consoleHandlers, agentconfig);
                if (!storageResults.result) params.consoleHandlers.LOGERROR(
                    `Host ${hostname} was added without its shared storage, fix the error and run Add shared storage.`);
                await _rebootHost(hostip, adminid, newPassword, hostsshkey, newsshport, agentconfig, params.consoleHandlers);
            }
            const result = {result: storageResults.result, stdout: scriptOutChunks[0], out: scriptOutChunks[0], err: results.stderr,
                stderr: results.stderr, cpumodel};
            return CMD_CONSTANTS.RESULT_WITH_METADATA(result, `Host ${hostname} added${storage ? ` with shared storage ${storage.name}` : ""}`);
        } else {
            if (storage) await _rebootHost(hostip, adminid, newPassword, hostsshkey, newsshport, agentconfig, params.consoleHandlers);  // addHost.sh skipped it
            _showError("Database error in adding the host.", hostip, newPassword, adminid, adminpass, oldsshport, newsshport, params.consoleHandlers||KLOUD_CONSTANTS.LOG); 
            return {result: false, stdout: scriptOutChunks[0], out: scriptOutChunks[0], err: results.stderr, stderr: results.stderr};
        }

    } else {_showError("Script error in initializing the host.", hostip, newPassword, adminid, adminpass, oldsshport, newsshport, params.consoleHandlers||KLOUD_CONSTANTS.LOG); return {
        result: false, out: results.stdout, stdout: results.stdout, stderr: results.stderr, err: results.stderr};}
}

function _showError(message, hostip, newPassword, userid, oldPassword, oldsshport, newsshport, consoleHandlers) {
    consoleHandlers.LOGERROR(`${message}. Host: ${hostip}`);
    consoleHandlers.LOGERROR(`Host ${hostip} initialization failed. Password and SSH ports may be changed.`);
    consoleHandlers.LOGERROR(`Login password for ${hostip} and user ${userid} is one of these now: ${oldPassword} or ${newPassword}. Further the SSH port is either ${oldsshport} or ${newsshport}.`);
}

/** Reboots the host through the given agent, addHost.sh skips its own reboot when the shared storage is set up after it */
function _rebootHost(hostip, adminid, password, hostkey, port, agentconfig, consoleHandlers) {
    return xforge_module.xforge({colors: KLOUD_CONSTANTS.COLORED_OUT, console: consoleHandlers, agent_config: agentconfig,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        other: [hostip, adminid, password, hostkey, port, `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/rebootHost.sh`]});
}
