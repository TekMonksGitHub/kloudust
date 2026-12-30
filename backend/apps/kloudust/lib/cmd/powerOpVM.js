/** 
 * powerOpVM.js - Performs the given power operation on the VM
 * 
 * Params - 0 - VM Name, 1 - Operation - start, stop, reboot, 
 *  forcestop, autostart, noautostart, pause, resume, hardboot
 * 
 * Before every start the VM's CPU model is checked against the host and switched
 * to the host's CPU model family if it can't run there (eg after a cold migration).
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const cpumodels = require(`${KLOUD_CONSTANTS.LIBDIR}/cpumodels.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

const POWER_OP_PARAMS_MAP = {
    "start": "start", "stop": "shutdown", "reboot": "reboot", "forcestop": "destroy", 
    "autostart": "autostart", "noautostart": "autostart --disable", "pause": "managedsave",
    "resume": "resume", "hardboot": "reset", "default": "start"
}

// autostart / noautostart don't change the power state so aren't here
const {BOOTING, RUNNING, STOPPED} = CMD_CONSTANTS.VM_POWER_STATES;
const POWER_OP_STATES_MAP = {
    "start": RUNNING, "reboot": BOOTING, "hardboot": BOOTING, "default": RUNNING, "resume": RUNNING,
    "stop": STOPPED, "forcestop": STOPPED, "pause": STOPPED
}

/**
 * Performs the given power operation on the VM
 * @param {array} params The incoming params - must be - type (centos8 only for now), ip, user id, password, ssh hostkey, VM name, [start|pause|stop|forcestop|reboot|autostart|noautostart] - default is start
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}
    
    const vm_name_raw = params[0], vm_name = createVM.resolveVMName(vm_name_raw), power_op = (params[1]||"default").toLowerCase();

    const vm = await dbAbstractor.getVM(vm_name);
    if (!vm) {params.consoleHandlers.LOGERROR("Bad VM name or VM not found"); return CMD_CONSTANTS.FALSE_RESULT();}
    
    const hostInfo = await dbAbstractor.getHostEntry(vm.hostname); 
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Bad hostname or host not found"); return CMD_CONSTANTS.FALSE_RESULT();}
    const hostCPUModel = await cpumodels.getHostCPUModel(hostInfo, params.consoleHandlers);

    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT, 
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: params.consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/powerOpVM.sh`,
            vm_name, POWER_OP_PARAMS_MAP[power_op], hostCPUModel
        ] 
    }

    const results = await xforge(xforgeArgs);
    if (results.result && POWER_OP_STATES_MAP[power_op]) await dbAbstractor.setVMPowerState(vm_name, POWER_OP_STATES_MAP[power_op]);
    return CMD_CONSTANTS.RESULT_WITH_METADATA(results, `VM ${vm_name_raw} ${power_op} operation completed`);
}