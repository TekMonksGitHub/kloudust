/**
 * manageK8sCluster.js - Creates, sets up, scales and deletes Kubernetes (k3s) clusters.
 *
 * Params - 0 - cluster name (1 to 10 letters or digits), 1 - operation, rest depend on the operation
 *  create - 2 - number of workers, 3 - admin password (generated if blank), 4 - node size (vsmall, small, medium,
 *      large), 5 - image name, 6 - admin user for the nodes. Only creates the VMs, run setup once they have booted
 *  setup - gives the new nodes their IPs, safe to run again. 2 - public (the master gets a public IP and firewall)
 *      or private, 3 - firewall rules as base64 encoded JSON (default rules if blank). Both are ignored once the
 *      master is set up
 *  scale - 2 - number of workers wanted, 3 - admin password for new workers (generated if blank)
 *  removeworker - 2 - the worker's VM name
 *  delete - deletes the cluster's VMs, firewall ruleset and Vnet
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const kubernetes = require(`${KLOUD_CONSTANTS.LIBDIR}/kubernetes.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

const OPERATIONS = {create: kubernetes.createCluster, setup: kubernetes.setupCluster, scale: kubernetes.scaleCluster,
    removeworker: kubernetes.removeWorker, delete: kubernetes.deleteCluster};

/**
 * Manages the Kubernetes clusters
 * @param {array} params The incoming params, see above for param documentation.
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}
    const [name_raw, operation, ...args] = [...params];

    return kubernetes.runSafely(params.consoleHandlers, async run => {
        if (!Object.hasOwn(OPERATIONS, operation)) throw new Error(`Bad operation, it must be one of ${Object.keys(OPERATIONS).join(", ")}.`);
        return OPERATIONS[operation](run, kubernetes.checkName(name_raw), ...args);
    });
}
