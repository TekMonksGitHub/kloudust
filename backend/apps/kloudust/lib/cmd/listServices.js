/**
 * listServices.js - Lists the Cloud Services of the current project, with their VMs.
 *
 * Every service has name, type, status, statusdetail, timestamp and vms, which are as in listVMsForOrgOrProject.
 * Kubernetes clusters also have workers, setupdone and mastersetup, and their VMs have role and setupdone.
 *
 * status is the one saved by the last getServiceStatus, and unknown if that is older than VM_POWER_STATE_VALID_TIME.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const kubernetes = require(`${KLOUD_CONSTANTS.LIBDIR}/kubernetes.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const listVMsForOrgOrProject = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/listVMsForOrgOrProject.js`);

const DESCRIBERS = {kubernetes: kubernetes.describeCluster};

/**
 * Lists the services
 * @param {array} params The incoming params, none are needed
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const rows = await dbAbstractor.listServices();
    if (!rows) {params.consoleHandlers.LOGERROR("Error loading the Cloud Services"); return CMD_CONSTANTS.FALSE_RESULT();}

    const vmParams = [KLOUD_CONSTANTS.env.org(), KLOUD_CONSTANTS.env.prj(), rows.map(row => row.type).join(",")]; vmParams.consoleHandlers = params.consoleHandlers;
    const allVMs = rows.length ? (await listVMsForOrgOrProject.exec(vmParams)).vms : [];
    const services = rows.map(({name, type, status, statusdetail, statuschecked, timestamp, vms, info}) => {      // info must not be returned, it has secrets
        const isValid = Date.now() - statuschecked <= KLOUD_CONSTANTS.CONF.VM_POWER_STATE_VALID_TIME*1000;
        const service = {name, type, ...(isValid ? {status, statusdetail} : {status: "unknown"}), timestamp, vms: allVMs.filter(vm => vms.some(({id}) => id == vm.id))};
        return Object.hasOwn(DESCRIBERS, type) ? DESCRIBERS[type](service, info) : service;
    });
    return {...CMD_CONSTANTS.TRUE_RESULT(`${services.length} services found`), services};
}
