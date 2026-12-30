/** 
 * resizeVM.js - Resizes the given VM. Can resize cores, memory, add additional
 * data disks, resize an existing disk (primary or a named one), and detach,
 * delete or re-attach a data disk.
 * 
 * Params - 0 - VM Name, 1 - cores to resize or empty if leaving them as is,
 * 2 - memory to resize in MB or empty if leaving it as is,
 * 3 - disk size to add in GB or to resize to, empty if leaving it as is,
 * 4 - disk name (needed when adding a new disk, resizing a named disk, detaching or re-attaching a named disk),
 * 5 - in place resize, will resize the selected disk; done live if the VM is running, no shutdown needed
 * 6 - restart should be set to true if needed,
 * 7 - remove disk, set to 'true' to detach the named disk from the VM (the disk
 *     file is kept on the host), or to 'delete' to detach it and also physically
 *     delete the disk file from the host
 * 8 - attach disk, set to 'true' to attach the named disk to the VM (the disk file must exist on the host + should be additional disk)
 * 
 * (C) 2022 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const quota = require(`${KLOUD_CONSTANTS.LIBDIR}/quota.js`);
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const vmRecovery = require(`${KLOUD_CONSTANTS.LIBDIR}/vmRecovery.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Resizes the given VM
 * @param {array} params The incoming params, see above for param documentation.
 */
module.exports.exec = async function(params) {
    const quotaScope = quota.createScope();   // org quota reserved by the command is released whatever the outcome
    try {return await _resizeVM(params, quotaScope);} finally {await quotaScope.releaseAll();}
}

/** Resizes the VM, quota reserved through quotaScope is released by exec */
async function _resizeVM(params, quotaScope) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}
    const [vm_name_raw, cores, memory, disk_new_gb, disk_name, inplace_disk_resize, restart, remove_disk, attach_disk] = [...params];
    const vm_name = createVM.resolveVMName(vm_name_raw);

    const isInplaceResize = inplace_disk_resize?.toString().toLowerCase() == 'true';
    const removeDiskMode = remove_disk?.toString().toLowerCase();   // 'true' to detach, 'delete' to detach and delete the file
    const isRemoveDisk = removeDiskMode == 'true' || removeDiskMode == 'delete';
    const isDeleteDisk = removeDiskMode == 'delete';
    const isAttachDisk = attach_disk?.toString().toLowerCase() == 'true';

    // Disk name checks for diff operations
    if (disk_new_gb && (!disk_name) && (!isInplaceResize) && (!isRemoveDisk)) { params.consoleHandlers.LOGERROR(
        "Disk name is needed if adding a new disk"); return CMD_CONSTANTS.FALSE_RESULT(); }
    if (isRemoveDisk && (!disk_name)) { params.consoleHandlers.LOGERROR(
        "Disk name is needed to detach a disk"); return CMD_CONSTANTS.FALSE_RESULT(); }
    if (isAttachDisk && (!disk_name)) { params.consoleHandlers.LOGERROR(
        "Disk name is needed to attach a disk"); return CMD_CONSTANTS.FALSE_RESULT(); }

    if (cores !== undefined && cores !== null && cores !== '') {
        const requestedCores = Number(cores);
        if (!Number.isInteger(requestedCores) || requestedCores < 1) {
            params.consoleHandlers.LOGERROR("CPU count must be a positive integer");
            return CMD_CONSTANTS.FALSE_RESULT();
        }
    }

    const vm = await dbAbstractor.getVM(vm_name);
    if (!vm) {params.consoleHandlers.LOGERROR("Bad VM name or VM not found"); return CMD_CONSTANTS.FALSE_RESULT();}

    if(vm.max_cpus < parseInt(cores)) {
        const error = `Cannot resize cores to ${cores}. Maximum allowed cores for this VM is ${vm.max_cpus}.`;
        params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);
    }

    const hostInfo = await dbAbstractor.getHostEntry(vm.hostname); 
    if (!hostInfo) {params.consoleHandlers.LOGERROR("Bad hostname for the VM or host not found"); return CMD_CONSTANTS.FALSE_RESULT();}

    // only growth is charged against the org quota, shrinking, detaching, attaching and deleting are not
    const quotaGrowth = _getQuotaGrowth(vm, cores, memory, disk_new_gb, disk_name, isInplaceResize, isRemoveDisk, isAttachDisk);
    if (Object.values(quotaGrowth).some(amount => (!(amount <= 0)))) {   // NaN goes to the quota check to be rejected
        const quotaReservation = await quotaScope.reserve(quota.RESOURCE_TYPES.VM, quotaGrowth, "resizeVM");
        if (!quotaReservation.allowed) {params.consoleHandlers.LOGERROR(quotaReservation.message); return CMD_CONSTANTS.FALSE_RESULT(quotaReservation.message);}
    }

    const xforgeArgs = {
        colors: KLOUD_CONSTANTS.COLORED_OUT, 
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: params.consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/resizeVM.sh`,
            vm_name, cores||"", memory||"", parseInt(disk_new_gb)||"", disk_name||"", isAttachDisk?"true":"false",
            isRemoveDisk?removeDiskMode:"false", isInplaceResize?"true":"false", restart?.toLowerCase()||"false"
        ]
    }

    const results = await xforge(xforgeArgs);

    if (results.result) {
        if (isDeleteDisk && disk_name) 
            vm.disks = vm.disks.filter(disk => disk.diskname != disk_name);
        else if (isRemoveDisk && disk_name)  
            vm.disks = vm.disks.map(disk => disk.diskname == disk_name ? {...disk, attached: false} : disk);
        else if (isAttachDisk && disk_name)  
            vm.disks = vm.disks.map(disk => disk.diskname == disk_name ? {...disk, attached: true} : disk);
        else if (disk_new_gb && isInplaceResize) {
            const resizedDiskName = disk_name || createVM.DEFAULT_DISK;
            const resizedDisk = vm.disks.find(disk => disk.diskname == resizedDiskName);
            vm.disks = vm.disks.filter(disk => disk.diskname != resizedDiskName); // pop old disk so we can replace its value
            vm.disks.push({diskname: resizedDiskName, size: parseInt(disk_new_gb)*1073741824, attached: resizedDisk ? resizedDisk.attached !== false : true});
        } else if (disk_new_gb && disk_name) {  // added a brand new data disk, attached by default
            vm.disks = vm.disks.filter(disk => disk.diskname != disk_name); // guard against a duplicate name
            vm.disks.push({diskname: disk_name, size: parseInt(disk_new_gb)*1073741824, attached: true});
        }

        if (!await dbAbstractor.addOrUpdateVMToDB(vm.name, vm.description, vm.hostname, vm.arch,
            vm.os, cores?cores:vm.cpus, vm.max_cpus, memory?memory*1024*1024:vm.memory, vm.disks, vm.creationcmd, vm.name_raw, vm.vmtype, vm.ips)) {
            params.consoleHandlers.LOGERROR("DB failed"); return {...results, result: false};
        }
        await vmRecovery.saveVMMetadata(vm, hostInfo, params.consoleHandlers);
        if (restart?.toLowerCase() == "true") await dbAbstractor.setVMPowerState(vm.name, CMD_CONSTANTS.VM_POWER_STATES.BOOTING); 
        results.resize = _getResize(vm, {cpus: parseInt(cores||vm.cpus), memory: memory?memory*1024*1024:vm.memory,
            disk: vm.disks.reduce((total, disk) => total+disk.size, 0)});
    } else {   // part of the resize may already be done on the host, record the VM's actual size in the DB and its metadata
        await _updateVMSizeFromHost(vm, hostInfo, params.consoleHandlers);
        await vmRecovery.saveVMMetadata(vm, hostInfo, params.consoleHandlers);
    }

    return CMD_CONSTANTS.RESULT_WITH_METADATA(results, `VM ${vm_name_raw} resize completed`);
}

/** Updates the VM's cores, memory and disks in the DB, and vm.disks, with its actual size read from the host */
async function _updateVMSizeFromHost(vm, hostInfo, consoleHandlers) {
    const results = await xforge({
        colors: KLOUD_CONSTANTS.COLORED_OUT,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/getVMSize.sh`, vm.name, CMD_CONSTANTS.SCRIPT_JSONOUT_SPLITTER,
            createVM.DEFAULT_DISK, vm.disks.map(disk => disk.diskname).join(" ")
        ]
    });
    let size; if (results.result) try {size = JSON.parse(results.stdout.split(CMD_CONSTANTS.SCRIPT_JSONOUT_SPLITTER)[1].trim());} catch (err) {consoleHandlers.LOGERROR(`Bad VM size script output ${results.stdout}`);}
    if (size) vm.disks = size.disks;   // so the VM's metadata is saved with its actual disks
    if ((!size) || (!await dbAbstractor.addOrUpdateVMToDB(vm.name, vm.description, vm.hostname, vm.arch,
            vm.os, size.cores, vm.max_cpus, size.memory, size.disks, vm.creationcmd, vm.name_raw, vm.vmtype, vm.ips)))
        consoleHandlers.LOGERROR(`Unable to update VM ${vm.name_raw} with its actual size from the host, the DB may not match the host.`);
}

/**
 * Returns the growth requested by this resize, in the units the quota uses. Zero if the resource is not growing.
 * Disk size is the added size for a new disk and the new size for an in place resize, so the existing size is deducted.
 */
function _getQuotaGrowth(vm, cores, memory, disk_new_gb, disk_name, isInplaceResize, isRemoveDisk, isAttachDisk) {
    const growth = (requested, current) => requested ? Math.max(0, parseInt(requested) - current) : 0;
    let disk_gb = 0; if (disk_new_gb && (!isRemoveDisk) && (!isAttachDisk)) {
        if (isInplaceResize) {
            const resizedDisk = vm.disks.find(disk => disk.diskname == (disk_name||createVM.DEFAULT_DISK));
            disk_gb = growth(disk_new_gb, resizedDisk ? resizedDisk.size/1073741824 : 0);
        } else disk_gb = growth(disk_new_gb, 0);
    }
    return {vms: 0, cores: growth(cores, vm.cpus), memory_mb: growth(memory, vm.memory/1048576), disk_gb};
}

/** Returns what changed, e.g. {type: "Upgraded", cpus: "2 → 4"}, memory and disk are in GB */
function _getResize(before, after) {
    const changed = ["cpus", "memory", "disk"].filter(key => after[key] != before[key]);
    const grew = changed.some(key => after[key] > before[key]), shrank = changed.some(key => after[key] < before[key]);
    const resize = {type: grew && shrank ? "Mixed" : grew ? "Upgraded" : shrank ? "Downgraded" : "No size change"};
    for (const key of changed) resize[key] = [before[key], after[key]].map(size => key == "cpus" ? size : +(size/1073741824).toFixed(2)).join(" → ");
    return resize;
}