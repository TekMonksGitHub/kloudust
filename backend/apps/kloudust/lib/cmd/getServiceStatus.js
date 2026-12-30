/**
 * getServiceStatus.js - Checks the health of a Cloud Service and saves it, listServices shows the saved one.
 *
 * Params - 0 - service type (its VM type), 1 - service name (cluster name for kubernetes, else the VM name)
 *
 * The result has status and optionally detail. status is starting, setupneeded, installing, healthy, degraded, down or error.
 * Types not in STATUS_CHECKS only get their VM checked, so vmup, starting or down.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const kubernetes = require(`${KLOUD_CONSTANTS.LIBDIR}/kubernetes.js`);
const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const getVMReadiness = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/getVMReadiness.js`);

const VM_WAIT_SECS = 10;
const STATUS_CHECKS = {     // service type: its check, called with (consoleHandlers, name) and returns {status, detail}
    kubernetes: kubernetes.getClusterStatus
};

/**
 * Checks the service
 * @param {array} params The incoming params, see above for param documentation.
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}
    const [type, name] = params;
    if (!type || !name) {params.consoleHandlers.LOGERROR("Missing service type or name"); return CMD_CONSTANTS.FALSE_RESULT();}

    const {status, detail} = await (Object.hasOwn(STATUS_CHECKS, type) ? STATUS_CHECKS[type] : _getVMStatus)(params.consoleHandlers, name);
    if (!await dbAbstractor.setServiceStatus(name, type, status, detail)) params.consoleHandlers.LOGWARN(`Unable to save the status of ${name}`);
    return {...CMD_CONSTANTS.TRUE_RESULT(`${name} is ${status}${detail ? `, ${detail}` : ""}`), status, detail};
}

async function _getVMStatus(consoleHandlers, name) {
    const vm = await dbAbstractor.getVM(createVM.resolveVMName(name)), host = vm && await dbAbstractor.getHostEntry(vm.hostname);
    if (!host) return {status: "error", detail: "its VM or host was not found"};
    const readiness = await getVMReadiness.checkReadiness(vm.name, host, consoleHandlers, VM_WAIT_SECS);
    return {status: readiness.status ? "vmup" : readiness.powerstate == CMD_CONSTANTS.VM_POWER_STATES.BOOTING ? "starting" : "down"};
}
