/** 
 * rebootHost.js - Reboots the Hypervisor host
 * 
 * Params - 0 - Host name
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const evictHost = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/evictHost.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const DEFAULT_HOST_REBOOT_WAIT_TIME = 90 * 1000;   // 1.5 minutes

/**
 * Reboots the Hypervisor host
 * @param {array} params The incoming params - must be the host name
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}
    
    const hostname = params[0], rebootWaitTime = _getRebootWaitTimeMS(params[1]), hostInfo = await dbAbstractor.getHostEntry(hostname); 
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Bad hostname or host not found"); return CMD_CONSTANTS.FALSE_RESULT();}
    if (!rebootWaitTime) {
        const error = "Reboot wait time must be a whole number of seconds between 1 and 1800.";
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    const evictParams = [hostname, true, false]; evictParams.consoleHandlers = params.consoleHandlers;
    const evictionResult = await evictHost.exec(evictParams);
    if (!evictionResult.result) return evictionResult;

    const vms = await dbAbstractor.listVMsForCloudAdmin(["*"], hostname) || [];
    const vmsToRestart = [];
    for (const vm of vms) {
        params.consoleHandlers.LOGINFO(`Requesting graceful shutdown of VM ${vm.name_raw}.`);
        try {
            const stopResult = await _stopVM(vm, hostInfo, params.consoleHandlers);
            if (stopResult.result) vmsToRestart.push(vm);
            if (!stopResult.result) params.consoleHandlers.LOGWARN(
                `Could not gracefully stop VM ${vm.name_raw}; the host reboot will continue. ${stopResult.err||""}`.trim());
        } catch (err) { params.consoleHandlers.LOGWARN(
            `Could not gracefully stop VM ${vm.name_raw}; the host reboot will continue. ${err}`); }
    }

    await dbAbstractor.auditHostAction(hostname, "reboot", KLOUD_CONSTANTS.env.userid());

    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT, 
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: params.consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/rebootHost.sh`
        ]
    }

    const results = await xforge(xforgeArgs);
    if (results.result) {
        await new Promise(resolve => setTimeout(resolve, rebootWaitTime));
        for (const vm of vmsToRestart) {
            params.consoleHandlers.LOGINFO(`Starting VM ${vm.name_raw} after host reboot.`);
            try {
                const startResult = await _startVM(vm, hostInfo, params.consoleHandlers);
                if (!startResult.result) params.consoleHandlers.LOGWARN(
                    `Could not start VM ${vm.name_raw} after host reboot. ${startResult.err||""}`.trim());
            } catch (err) { params.consoleHandlers.LOGWARN(`Could not start VM ${vm.name_raw} after host reboot. ${err}`); }
        }
    }

    const unevictParams = [hostname, false, false]; unevictParams.consoleHandlers = params.consoleHandlers;
    const unevictionResult = await evictHost.exec(unevictParams);
    if (!unevictionResult.result) return unevictionResult;
    return {...results, result: true};
}

/** Performs the same graceful virsh shutdown used by the VM stop operation. */
async function _stopVM(vm, hostInfo, consoleHandlers) {
    return _powerOpVM(vm, hostInfo, consoleHandlers, "shutdown");
}

async function _startVM(vm, hostInfo, consoleHandlers) {
    return _powerOpVM(vm, hostInfo, consoleHandlers, "start");
}

async function _powerOpVM(vm, hostInfo, consoleHandlers, operation) {
    return xforge({
        colors: KLOUD_CONSTANTS.COLORED_OUT,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/powerOpVM.sh`, vm.name, operation
        ]
    });
}

function _getRebootWaitTimeMS(rebootWaitSeconds) {
    if (!rebootWaitSeconds || rebootWaitSeconds === "") return DEFAULT_HOST_REBOOT_WAIT_TIME;
    const seconds = Number(rebootWaitSeconds);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : null;
}
