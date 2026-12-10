/**
 * cpumodels.js - Host CPU model families for VM placement and migration.
 *
 * Each host gets one CPU model: the highest named libvirt model its vendor chain
 * allows that the host reports as usable. VMs are created with that model, live
 * migration only goes to same vendor hosts with the same or a higher ranked model,
 * and VM start fixes the domain CPU model if it can't run on the current host.
 *
 * The chains below are ordered oldest to newest and each entry is a superset of
 * the entries before it, so a higher index can always run a lower index model.
 * Models which break the chain (Opteron_G2-G5, Cooperlake, DiamondRapids,
 * client-only and E-core parts) are left out on purpose, such hosts simply
 * pick the best chain entry they can run. The non-IBRS Westmere and SandyBridge
 * models are also excluded because they drop spec-ctrl from the preceding model.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

const CPU_MODEL_CHAINS = {
    intel: ["Conroe", "Penryn", "Nehalem", "Nehalem-IBRS", "Westmere-IBRS", "SandyBridge-IBRS", "IvyBridge-IBRS", 
        "Haswell-noTSX-IBRS", "Broadwell-noTSX-IBRS", "Skylake-Client-noTSX-IBRS", "Skylake-Server-noTSX-IBRS", 
        "Cascadelake-Server-noTSX", "Icelake-Server-noTSX", "SapphireRapids", "GraniteRapids"],
    amd: ["Opteron_G1", "EPYC-IBPB", "EPYC-Rome", "EPYC-Milan", "EPYC-Genoa", "EPYC-Turin"]
};

exports.HOST_MODEL = "host-model";              // x86 host with no usable chain model
exports.HOST_PASSTHROUGH = "host-passthrough";  // ARM and other non x86 hosts

/**
 * Returns the CPU vendor (intel, amd, or the lower cased raw vendor) from the
 * host processor string, which is in Vendor:Name:Model:Speed format.
 * @param {string} processor The host processor string
 * @returns The vendor
 */
exports.getVendor = function(processor="") {
    const processor_lc = processor.toLowerCase();
    if (processor_lc.includes("intel")) return "intel";
    if (processor_lc.includes("amd")) return "amd";
    return processor_lc.split(":")[0];
}

/**
 * Picks the highest chain CPU model the host can run.
 * @param {string} vendor The raw vendor ID from lscpu, eg GenuineIntel
 * @param {string} usableModels Comma separated libvirt models the host reports as usable
 * @returns The CPU model name, or host-model / host-passthrough if no chain model fits
 */
exports.pickHighestCPUModel = function(vendor, usableModels="") {
    const chain = CPU_MODEL_CHAINS[exports.getVendor(vendor)];
    if (!chain) return exports.HOST_PASSTHROUGH;

    const usable = usableModels.split(",");
    for (let i = chain.length-1; i >= 0; i--) if (usable.includes(chain[i])) return chain[i];
    return exports.HOST_MODEL;
}

/**
 * Returns the rank of a CPU model within its vendor chain, -1 if it is not a chain model.
 * @param {string} vendor The vendor (intel or amd)
 * @param {string} cpumodel The CPU model
 */
exports.getRank = (vendor, cpumodel) => (CPU_MODEL_CHAINS[vendor]||[]).indexOf(cpumodel);

/**
 * Returns the virt-install --cpu argument for the given host CPU model.
 * @param {string} cpumodel The host CPU model
 */
exports.getVirtInstallCPUArg = cpumodel => (cpumodel == exports.HOST_MODEL || cpumodel == exports.HOST_PASSTHROUGH) ?
    `--cpu ${cpumodel}` : `--cpu ${cpumodel},match=exact`;

/**
 * Checks whether a VM running on the source host can be live migrated to the target host.
 * Same vendor is required. For chain models the target must be the same or higher rank.
 * For host-model / host-passthrough hosts the processors must be identical.
 * @param {object} sourceHost Source host entry, cpumodel must be resolved
 * @param {object} targetHost Target host entry, cpumodel must be resolved
 * @returns true if live migration will work, false otherwise
 */
exports.canLiveMigrate = function(sourceHost, targetHost) {
    const sourceVendor = exports.getVendor(sourceHost.processor), targetVendor = exports.getVendor(targetHost.processor);
    if (sourceVendor != targetVendor) return false;

    const sourceRank = exports.getRank(sourceVendor, sourceHost.cpumodel), targetRank = exports.getRank(targetVendor, targetHost.cpumodel);
    if (sourceRank != -1 && targetRank != -1) return targetRank >= sourceRank;

    // unranked, only identical processors (ignoring the speed field) are safe
    return _processorWithoutSpeed(sourceHost.processor) == _processorWithoutSpeed(targetHost.processor);
}

/**
 * Returns the CPU model for the host. Hosts added before CPU models were tracked
 * are detected once over SSH and the result is saved to the DB.
 * @param {object} hostInfo The host entry from the DB, cpumodel is set on it as well
 * @param {object} consoleHandlers The console handlers
 * @returns The host CPU model
 */
exports.getHostCPUModel = async function(hostInfo, consoleHandlers) {
    if (hostInfo.cpumodel) return hostInfo.cpumodel;

    const results = await xforge({
        colors: KLOUD_CONSTANTS.COLORED_OUT,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/getHostCPUModels.sh`,
            CMD_CONSTANTS.SCRIPT_JSONOUT_SPLITTER
        ]
    });

    let cpuInfo = {};
    try {cpuInfo = JSON.parse(results.stdout.split(CMD_CONSTANTS.SCRIPT_JSONOUT_SPLITTER)[1].trim());} catch (err) {
        consoleHandlers.LOGWARN(`Unable to detect CPU models for host ${hostInfo.hostname}, using ${exports.HOST_MODEL}.`);
        return exports.getVendor(hostInfo.processor) in CPU_MODEL_CHAINS ? exports.HOST_MODEL : exports.HOST_PASSTHROUGH;
    }

    hostInfo.cpumodel = exports.pickHighestCPUModel(cpuInfo.cpuvendor, cpuInfo.cpumodels);
    await dbAbstractor.updateHostCPUModel(hostInfo.hostname, hostInfo.cpumodel);
    consoleHandlers.LOGINFO(`Detected CPU model ${hostInfo.cpumodel} for host ${hostInfo.hostname}.`);
    return hostInfo.cpumodel;
}

const _processorWithoutSpeed = processor => processor.split(":").slice(0, 3).join(":").toLowerCase();
