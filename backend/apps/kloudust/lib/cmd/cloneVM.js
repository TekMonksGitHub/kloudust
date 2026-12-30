/** 
 * cloneVM.js - Clones a VM on the same host
 * 
 * Params
 * 0 - The VM name of the VM to clone
 * 1 - The VM name of the cloned VM
 * 2 - Optional: Number of clones to make, assumed to be one
 * 3 - Optional: The new hosting project for this VM, only works if org or cloud admins are logged in
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const quota = require(`${KLOUD_CONSTANTS.LIBDIR}/quota.js`);
const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const deleteVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/deleteVM.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Clones a VM on the same host
 * @param {array} params The incoming params - must be - VM name, Cloned VM name
 */
module.exports.exec = async function(params) {
    const quotaScope = quota.createScope();   // org quota reserved by the command is released whatever the outcome
    try {return await _cloneVM(params, quotaScope);} finally {await quotaScope.releaseAll();}
}

/** Clones the VM, quota reserved through quotaScope is released by exec */
async function _cloneVM(params, quotaScope) {
    const [vm_name_raw, cloned_vm_name_raw, number_of_clones_raw, hosting_project] = [...params]; 
    const number_of_clones = number_of_clones_raw.trim().length ? parseInt(number_of_clones_raw) : 1;
    const vm_name = createVM.resolveVMName(vm_name_raw);
    const vm = await dbAbstractor.getVM(vm_name);
    if (!vm) {params.consoleHandlers.LOGERROR("Bad VM name or VM not found"); return false;}
    
    const hostInfo = await dbAbstractor.getHostEntry(vm.hostname); 
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Bad hostname or host not found"); return false;}

    // all the clones are reserved against the org quota up front, so a batch is never created partially
    const quotaReservation = await quotaScope.reserve(quota.RESOURCE_TYPES.VM, {vms: number_of_clones, cores: vm.cpus*number_of_clones,
        memory_mb: vm.memory/1048576*number_of_clones, disk_gb: vm.disk/1073741824*number_of_clones}, "cloneVM");
    if (!quotaReservation.allowed) {params.consoleHandlers.LOGERROR(quotaReservation.message); return CMD_CONSTANTS.FALSE_RESULT(quotaReservation.message);}

    const finalResults = [];
    for (let i = 0; i < number_of_clones; i++) {
        if (i > 0) await quota.renew(quotaReservation.token);  // fresh TTL for each clone, so a long batch keeps its hold
        const clone_vm_name_raw = i > 0 ? `${cloned_vm_name_raw}${i+1}` : cloned_vm_name_raw;
        const clone_vm_name = createVM.resolveVMName(clone_vm_name_raw, hosting_project);
        const results = await _cloneVMReal(vm, clone_vm_name, hostInfo, hosting_project, clone_vm_name_raw, params); 
        finalResults.push(results);
        if (!results.result) return _getFinalResult(finalResults);    // failed
    }
    return _getFinalResult(finalResults);
}

function _getFinalResult(allResults) {
    const finalResult = {result: true, out: "", err: "", stdout: "", stderr: ""};
    for (const result of allResults) {
        if (finalResult.result) finalResult.result = result.result; // once false we are false
        finalResult.out += result.out + "\n"; finalResult.stdout = finalResult.out;
        finalResult.err += result.err + "\n"; finalResult.stderr = finalResult.stderr;
    }
    return finalResult;
}

async function _cloneVMReal(vm, clone_vm_name, hostInfo, hosting_project, clone_vm_name_raw, params) {
    const availableHosts = await dbAbstractor.getAvailableHosts(vm.cpus, vm.memory, vm.disk, vm.arch,
        {cpu_factor: KLOUD_CONSTANTS.CONF.VCPU_TO_PHYSICAL_CPU_FACTOR, mem_factor: KLOUD_CONSTANTS.CONF.VMEM_TO_PHYSICAL_MEM_FACTOR});
    let currentHostCanHost = false; for (const availableHost of availableHosts) if (availableHost.hostname == hostInfo.hostname) currentHostCanHost = true;
    if (!currentHostCanHost) {
        const error = "The cloud host is out of capacity for VM cloning. Unable to clone.";
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT, 
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: params.consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/cloneVM.sh`,
            vm.name, clone_vm_name, clone_vm_name_raw
        ]
    }

    const results = await xforge(xforgeArgs);
    if (results.result) {
        if (await dbAbstractor.addOrUpdateVMToDB(clone_vm_name, vm.description, vm.hostname, vm.arch, 
            vm.os, vm.cpus, vm.max_cpus, vm.memory, vm.disks, vm.creationcmd, clone_vm_name_raw, vm.vmtype, 
            undefined, hosting_project, undefined, CMD_CONSTANTS.VM_POWER_STATES.BOOTING))
            return CMD_CONSTANTS.RESULT_WITH_METADATA(results, `VM ${clone_vm_name_raw} cloned from ${vm.name_raw}`);
        else {  // adding to DB failed, remove the clone from the host and return false
            if (!(await deleteVM.deleteVMFromHost(clone_vm_name, hostInfo, params.consoleHandlers)).result)
                params.consoleHandlers.LOGERROR(`Unable to remove VM ${clone_vm_name_raw} from host ${hostInfo.hostname}, it must be deleted manually.`);
            params.consoleHandlers.LOGERROR("DB failed"); return {...results, result: false};
        }
    } else return results;
}