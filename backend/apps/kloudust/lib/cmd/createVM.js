/** 
 * createVM.js - Creates VM from URI download or catalog image.
 * 
 * Params - 0 - VM name, 1 - VM description, 2 - cores, 3 - memory in MB, 4 - disk in GB, 5 - Vnet,
 *  6 - image name, 7 - cloud init data in JSON (or YAML format), 8 - force overwrite, if true
 *  in case the HOST has a VM by the same name already, it will be overwrittern, 9 - max cores
 *  is the maximum cores we can hotplug, 10 - max memory is the max memory we can hotplug, 
 *  11 - additional creation params (optional), 12 - vm type, default is vm, or anything else
 *  13 - No QEMU agent - "true" if no needed else "false", 14 - set to true to not install qemu-agent, 
 *  15 - KVM network name (only cloud admins can do this) else Qemu user network, 
 *  16 - hostname for the VM (only cloud admins can do this), 17 - the Cloud Service this VM belongs to, if skipped
 *  and the VM type is a service's then the VM is added as a service of its own
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const vnet = require(`${KLOUD_CONSTANTS.LIBDIR}/vnet.js`);
const kdutils = require(`${KLOUD_CONSTANTS.LIBDIR}/utils.js`);
const cpumodels = require(`${KLOUD_CONSTANTS.LIBDIR}/cpumodels.js`);
const quota = require(`${KLOUD_CONSTANTS.LIBDIR}/quota.js`);
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const deleteVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/deleteVM.js`);
const addVMVnet = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/addVMVnet.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Creates VM from URI download or catalog image
 * @param {array} params See documented params
 */
module.exports.exec = async function(params) {
    const quotaScope = quota.createScope();   // org quota reserved by the command is released whatever the outcome
    try {return await _createVM(params, quotaScope);} finally {await quotaScope.releaseAll();}
}

/** Creates the VM, quota reserved through quotaScope is released by exec */
async function _createVM(params, quotaScope) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [vm_name_raw, vm_description, cores_s, memory_s, disk_s, vnet_name, creation_image_name, cloudinit_data, 
        force_overwrite, max_cores_s, max_memory_s, additional_params, vmtype_raw, no_qemu_agent_raw, 
        network_name_raw, hostname, service_name] = [...params];
    const vm_name = exports.resolveVMName(vm_name_raw), cores = parseInt(cores_s), memory = parseInt(memory_s), diskgb = parseInt(disk_s), disk = diskgb*1073741824, 
        max_cores = parseInt(max_cores_s||cores_s) > cores ? parseInt(max_cores_s||cores_s) : Math.min(cores * KLOUD_CONSTANTS.CONF.MAX_CORES_MULTIPLIER, KLOUD_CONSTANTS.CONF.VM_MAX_CORES), 
        max_memory = parseInt(max_memory_s||memory_s) > memory ? parseInt(max_memory_s||memory_s) : Math.min(memory * KLOUD_CONSTANTS.CONF.MAX_MEMORY_MULTIPLIER, KLOUD_CONSTANTS.CONF.VM_MAX_MEMORY),
        no_qemu_agent = no_qemu_agent_raw?.toLowerCase() == "true" ? "true" : "false", vmtype = vmtype_raw||exports.VM_TYPE_VM,
        kvm_network_name = roleman.isCloudAdminLoggedIn() ? network_name_raw||vnet.KD_DEFAULT_HOST_NETWORK:vnet.KD_DEFAULT_HOST_NETWORK;

    if (memory < 1024) {
        const error = "VM memory must be at least 1024 MB."; 
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    if (diskgb < 5){
        const error = "VM disk size must be at least 5 GB.";
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    if (await dbAbstractor.getVM(vm_name)) {  // VM exists
        const error = `VM with the name ${vm_name_raw} exists already for this project`;
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    const orgResource = await dbAbstractor.getOrgResourceForProject(roleman.getCurrentOrg(), creation_image_name);
    const kdResource = orgResource ? orgResource : await dbAbstractor.getHostResourceForProject(creation_image_name);
    if (!kdResource) {
        params.consoleHandlers.LOGERROR("Bad resource name or resource not found"); return CMD_CONSTANTS.FALSE_RESULT();
    }

    // reserve the org quota first, if allowed then the normal host capacity check below runs
    const quotaReservation = await quotaScope.reserve(quota.RESOURCE_TYPES.VM, {vms: 1, cores, memory_mb: memory, disk_gb: diskgb}, "createVM");
    if (!quotaReservation.allowed) {params.consoleHandlers.LOGERROR(quotaReservation.message); return CMD_CONSTANTS.FALSE_RESULT(quotaReservation.message);}

    const forceHostByAdmin = hostname && hostname.trim().length && roleman.isCloudAdminLoggedIn();
    const hostInfo = forceHostByAdmin ? await dbAbstractor.getHostEntry(hostname) : 
        await dbAbstractor.getAvailableHostInfo(cores, memory*1024*1024, disk, kdResource.processorarchitecture, 
            {cpu_factor: KLOUD_CONSTANTS.CONF.VCPU_TO_PHYSICAL_CPU_FACTOR, 
                mem_factor: KLOUD_CONSTANTS.CONF.VMEM_TO_PHYSICAL_MEM_FACTOR}); 
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Unable to find a suitable host."); return CMD_CONSTANTS.FALSE_RESULT();}

    const extrainfoSplits = kdResource.extrainfo?kdResource.extrainfo.split(":"):[null,null];
    let ostype = extrainfoSplits[0], imgtype = extrainfoSplits[1];
    if (!ostype) {
        params.consoleHandlers.LOGWARN("Missing OS type in resource definition, assuming generic Linux");
        ostype = "linux2018";
    }

    const fromCloudImg = imgtype?.toLowerCase().endsWith("iso") ? "false": "true";  // only ISOs are installable disks
    if (!fromCloudImg) params.consoleHandlers.LOGWARN("Not a cloud capable image, VM will probably not work");

    // Use the CPU model family recorded for the host, it is always one the host can run
    const cpu_model_arg = cpumodels.getVirtInstallCPUArg(await cpumodels.getHostCPUModel(hostInfo, params.consoleHandlers));

    const vmNanoID = kdutils.nanoid("v"), dontCacheImage = orgResource ? true : false;
    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT, 
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: params.consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/createVM.sh`,
            vm_name, vm_description, cores, memory, diskgb, creation_image_name, kdResource.uri, ostype, 
            fromCloudImg, Buffer.from(cloudinit_data||"undefined").toString("base64"), KLOUD_CONSTANTS.env.org(), KLOUD_CONSTANTS.env.prj(),
            force_overwrite||"false", max_cores, max_memory, additional_params, no_qemu_agent, 
            kvm_network_name, vmNanoID, cpu_model_arg, dontCacheImage 
        ]
    }

    const results = await xforge(xforgeArgs);
    if (results.result) {
        if (await dbAbstractor.addOrUpdateVMToDB(vm_name, vm_description, hostInfo.hostname, kdResource.processorarchitecture,
                ostype, cores, max_cores, memory*1024*1024, [{diskname: exports.DEFAULT_DISK, size: disk}], 
                ["createVM ", ...params].join(" "), vm_name_raw, vmtype, undefined, undefined, undefined, CMD_CONSTANTS.VM_POWER_STATES.BOOTING) && 
                await exports.addVMToServices(vm_name, vm_name_raw, vmtype, service_name)) {
                
            if (vnet_name && vnet_name.trim().length) {   // add VM to the given Virtual network
                const paramsVnet = [vm_name_raw, vnet_name, "true"]; paramsVnet.consoleHandlers = params.consoleHandlers;
                const vnetResults = await addVMVnet.exec(paramsVnet);
                if (!vnetResults.result) {  // adding to Vnet failed, cleanup and return false
                    await deleteVM.exec(paramsVnet);    // takes same params
                    params.consoleHandlers.LOGERROR("Virtual network addition failed");
                    return vnetResults;
                }
            } 
            return results; // adding to host, database and virtual network all worked
        }
        else {  // adding to DB failed, cleanup and return false
            if (!(await deleteVM.deleteVMFromHost(vm_name, hostInfo, params.consoleHandlers)).result)
                params.consoleHandlers.LOGERROR(`Unable to remove VM ${vm_name_raw} from host ${hostInfo.hostname}, it must be deleted manually.`);
            await dbAbstractor.deleteVM(vm_name);
            params.consoleHandlers.LOGERROR("DB failed"); return {...results, result: false};
        }
    } else return results;  // creating the VM on the host itself failed
}

/** Links the VM to the given Cloud Service, or adds it as its own service if its type is a service's. @return false if the DB failed */
exports.addVMToServices = async (vm_name, vm_name_raw, vmtype, service_name, project) => {
    if (!service_name && !KLOUD_CONSTANTS.CONF.CLOUD_SERVICES_VMTYPES?.[vmtype]) return true;
    if (!service_name && !await dbAbstractor.addService(vm_name_raw, vmtype, {}, null, project)) return false;
    return await dbAbstractor.addVMToService(service_name||vm_name_raw, vmtype, vm_name, project);
}

/** @return The internal VM name for the given raw VM name or null on error */
exports.resolveVMName = (vm_name_raw, project) => vm_name_raw?`${vm_name_raw}_${KLOUD_CONSTANTS.env.org()}_${project||KLOUD_CONSTANTS.env.prj()}`.toLowerCase().replace(/\s/g,"_"):null;
exports.unresolveVMName = vm_name => vm_name ? vm_name.substring(0, vm_name.toLowerCase().indexOf(KLOUD_CONSTANTS.env.org().toLowerCase()) - 1).replace(/_/g, " ") : null;

exports.DEFAULT_DISK = "__org_kloudust_default_disk_name";
exports.VM_TYPE_VM = "vm";