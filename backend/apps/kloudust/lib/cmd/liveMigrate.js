/** 
 * liveMigrate.js - Live migrates a VM. Only cloud admins can run
 * this command.
 * 
 * Params - 0 - vm_name, 1 - hostname for the host to move to
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const deleteVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/deleteVM.js`);
const vnet = require(`${KLOUD_CONSTANTS.LIBDIR}/vnet.js`);
const addVMVnet = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/addVMVnet.js`);
const liveMigrateHostHelper = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/liveMigrateHostHelper.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const getVMReadiness = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/getVMReadiness.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Live migrates a VM
 * @param {array} params The incoming params, see above
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}
    const vm_name_raw = params[0], vm_name = createVM.resolveVMName(vm_name_raw), hostToName = params[1];

    const vm = await dbAbstractor.getVM(vm_name);
    if (!vm) {params.consoleHandlers.LOGERROR("Bad VM name or VM not found"); return CMD_CONSTANTS.FALSE_RESULT();}

    const hostInfo = await dbAbstractor.getHostEntry(vm.hostname); 
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Bad hostname for the VM or host not found"); return CMD_CONSTANTS.FALSE_RESULT();}
    const readiness = await getVMReadiness.checkReadiness(vm.name, hostInfo, params.consoleHandlers);
    if (!readiness.status) {
        params.consoleHandlers.LOGERROR(`VM ${vm.name_raw} is not ready for guest-agent-dependent operations`);
        return CMD_CONSTANTS.FALSE_RESULT();
    }

    const hostToInfo = await dbAbstractor.getHostEntry(hostToName); 
    if (!hostToInfo) {params.consoleHandlers.LOGERROR("Bad hostname for host to."); return CMD_CONSTANTS.FALSE_RESULT();}

    const compatibleHostsResult = await liveMigrateHostHelper.getCompatibleHostsForLiveMigration(vm_name_raw, params.consoleHandlers);
    if (!compatibleHostsResult.result) {
        params.consoleHandlers.LOGERROR(compatibleHostsResult.error || "Unable to locate compatible hosts for live migration");
        return CMD_CONSTANTS.FALSE_RESULT(compatibleHostsResult.error || "Unable to locate compatible hosts for live migration");
    }

    let isCompatibleHost = false;
    for (const compatibleHost of compatibleHostsResult.hosts) {
        if (compatibleHost.hostname == hostToName) {
            isCompatibleHost = true;
            break;
        }
    }

    if (!isCompatibleHost) {
        params.consoleHandlers.LOGERROR(`Host ${hostToName} is not a compatible destination for live migration of VM ${vm_name_raw}`);
        return CMD_CONSTANTS.FALSE_RESULT(`Host ${hostToName} is not a compatible destination for live migration of VM ${vm_name_raw}`);
    }

    const vm_vnets = await addVMVnet.getVMVnets(vm.name_raw);
    for (const vm_vnet of vm_vnets) {
        const vnet_name = await dbAbstractor.getVnetName(vm_vnet);
        const vnetExpansionResult = await vnet.expandVnetToHost(vnet_name.name, hostToInfo, params.consoleHandlers, true);
    }

    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT, 
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: params.consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/liveMigrate.sh`,
            vm_name, hostToInfo.hostaddress, hostToInfo.rootid, hostToInfo.rootpw, hostToInfo.hostkey, hostToInfo.port
        ]
    }

    const results = await xforge(xforgeArgs);
    if (results.result) {
            const xforgeGuestExec = {
            colors: KLOUD_CONSTANTS.COLORED_OUT, 
            file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
            console: params.consoleHandlers,
            other: [
                hostToInfo.hostaddress, hostToInfo.rootid, hostToInfo.rootpw, hostToInfo.hostkey, hostToInfo.port,
                `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/guestNetworkReapply.sh`,
                vm.name,"netplan apply"
            ]
        }

        const execResult = await xforge(xforgeGuestExec);
        // on shared storage both hosts use the same disks, deleting the VM on the new host would recycle the only copy
        const sharedStorage = (results.stdout||"").includes("KD_SHARED_STORAGE=true");

        if (!await dbAbstractor.updateVMHost(vm.id, hostToName)) {  // fix the DB, if failed give up
            params.consoleHandlers.LOGERROR(`DB failed but VM ${vm_name_raw} was migrated to ${hostToName}, aborting.`); 
            if (sharedStorage) params.consoleHandlers.LOGERROR(`VM ${vm_name_raw} is left running on ${hostToName}, fix its host in the DB.`);
            else if (!await deleteVM.deleteVMFromHost(vm_name, hostToInfo, params.consoleHandlers)) {   // cleanup new host in case of issues
                params.consoleHandlers.LOGERROR(`Unable to delete the VM ${vm_name_raw} from the new host, cleanup failed.`);
            }
            return {...results, result: false}; 
        } else if (!await deleteVM.deleteVMFromHost(vm_name, hostInfo, params.consoleHandlers, sharedStorage)) {  // remove from old host, keep its disks only if the new host uses them
            params.consoleHandlers.LOGERROR(`Unable to delete the VM ${vm_name_raw} from the original host, leaving intact.`);
            if (!sharedStorage && !await deleteVM.deleteVMFromHost(vm_name, hostToInfo, params.consoleHandlers)) {   // cleanup new host in case of issues
                params.consoleHandlers.LOGERROR(`Unable to delete the VM ${vm_name_raw} from the new host, cleanup failed.`);
            }
            return {...results, result: false}; 
        } else return CMD_CONSTANTS.RESULT_WITH_METADATA(results, `VM ${vm_name_raw} migrated to host ${hostToName}`);
    } else return results;
}
