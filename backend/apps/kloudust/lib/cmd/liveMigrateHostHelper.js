/**
 * liveMigrateHostHelper.js - Finds compatible destination hosts for live migration.
 * Uses the generic available-host chooser first, then applies live-migration-specific filters:
 * the target must be the same CPU vendor with the same or a higher CPU model family than the
 * source host, see cpumodels.js.
 * 
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const cpumodels = require(`${KLOUD_CONSTANTS.LIBDIR}/cpumodels.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);

exports.getCompatibleHostsForLiveMigration = async function(vm_name_raw, consoleHandlers) {
    const vm_name = createVM.resolveVMName(vm_name_raw);
    const vm = await dbAbstractor.getVM(vm_name);
    if (!vm) return {result: false, error: "Bad VM name or VM not found"};

    const sourceHost = await dbAbstractor.getHostEntry(vm.hostname);
    if (!sourceHost) return {result: false, error: "Bad hostname for the VM or host not found"};

    const sourceVendor = cpumodels.getVendor(sourceHost.processor);
    if (!sourceVendor) return {result: false, error: `Unknown CPU vendor for source host ${sourceHost.hostname}`};
    const sourceCPUModel = await cpumodels.getHostCPUModel(sourceHost, consoleHandlers);
    const sourceStorage = await dbAbstractor.getHostStorage(sourceHost.hostname);

    const availableHosts = await dbAbstractor.getAvailableHosts(vm.cpus, vm.memory, 0, vm.arch, {   // disk is checked below
        cpu_factor: KLOUD_CONSTANTS.CONF.VCPU_TO_PHYSICAL_CPU_FACTOR,
        mem_factor: KLOUD_CONSTANTS.CONF.VMEM_TO_PHYSICAL_MEM_FACTOR
    });
    if (!availableHosts) return {result: false, error: "Unable to fetch available hosts"};

    const compatibleHosts = [];
    for (const availableHost of availableHosts) {
        if (availableHost.hostname == sourceHost.hostname) continue;

        const hostInfo = await dbAbstractor.getHostEntry(availableHost.hostname);
        if (!hostInfo) continue;
        // on the same shared storage the disks are not copied, so the VM needs no free space there
        const sameStorage = sourceStorage && (await dbAbstractor.getHostStorage(hostInfo.hostname))?.id == sourceStorage.id;
        if (!sameStorage && availableHost.free_disk < vm.disk) continue;

        if (cpumodels.getVendor(hostInfo.processor) != sourceVendor) continue;   // skip the SSH backfill for other vendors
        await cpumodels.getHostCPUModel(hostInfo, consoleHandlers);
        if (!cpumodels.canLiveMigrate(sourceHost, hostInfo)) continue;

        compatibleHosts.push({
            ...hostInfo,
            free_cpu: availableHost.free_cpu,
            free_ram: availableHost.free_ram,
            free_disk: availableHost.free_disk
        });
    }

    return {result: true, vm, sourceHost, sourceVendor, sourceCPUModel, hosts: compatibleHosts};
}