/**
 * Kloudust's Kubernetes (k3s) cluster handler. Used by the manageK8sCluster command.
 *
 * A cluster is 1 master and 1 to 10 workers on a private Vnet. The master can get a public IP which serves
 * the API (https://<IP>:6443) and LoadBalancer services. It is a kubernetes service in the services table whose
 * info is {token, servertoken, subnet, image, size, adminid}, token being the k3s agent token. Its nodes are the service's VMs.
 *
 * Each cluster in a project has its own Vnet range, <SUBNET_PREFIX>.<1 to 254>.0/24: 3 is the master, 10 to 99 are for workers,
 * 100 onwards are free for secondary IPs. SUBNET_PREFIX is in CLOUD_SERVICES_VMTYPES.kubernetes in kloudust.json, eg 172.16.
 * The cluster's range is saved in its info as subnet, eg 172.16.1, so changing SUBNET_PREFIX only affects new clusters.
 *
 * Once new nodes have booted, setupCluster gives them their tokens and IPs, and the master its firewall. A node is set up
 * when it has its Vnet IP. cmd/scripts/k8sNode.sh, which runs in each node, installs k3s once that IP is there,
 * so it is always assigned last.
 *
 * The master also gets /etc/kloudust/cluster.enc, its cluster id and server token encrypted with Kloudust's key. It proves
 * which cluster is calling Kloudust, for autoscaling. Always compare its token with the DB, as decrypting proves nothing.
 *
 * k3s installs from get.k3s.io. CLOUD_SERVICES_VMTYPES.kubernetes in kloudust.json: K3S_VERSION pins a
 * version (default latest stable).
 * Offline: set K3S_MIRROR = "http://<ip>:<port>" and an exact K3S_VERSION. Mirror layout: install.sh,
 * <version>/{k3s, sha256sum-amd64.txt, k3s-airgap-images-amd64.tar.zst}, rpm/el<major>/{container-selinux.rpm,
 * k3s-selinux.rpm}. The RPMs must match the image's EL version, else the node stops.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const fs = require("fs");
const crypto = require("crypto");
const crypt = require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/crypt.js`);
const vnet = require(`${KLOUD_CONSTANTS.LIBDIR}/vnet.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const getVMReadiness = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/getVMReadiness.js`);
const createFirewallRuleset = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createFirewallRuleset.js`);

const VM_TYPE_K8S = "kubernetes", MASTER = "master", WORKER = "worker", PUBLIC = "public", PRIVATE = "private";
const MAX_WORKERS = 10, MAX_SUBNET = 254, SHUTDOWN_WAIT_MS = 45000, ASSIGN_IP_ATTEMPTS = 5, STATUS_WAIT_SECS = 20, BOOT_WAIT_SECS = 10, TOKENS_WAIT_SECS = 10;
const SIZES = {vsmall: [1, 2048, 20], small: [2, 4096, 40], medium: [4, 8192, 80], large: [8, 16384, 160]};     // cores, memory MB, disk GB
const NAME_PATTERN = /^[a-z0-9]{1,10}$/, ADMIN_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/, PASSWORD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+=@-]{7,}$/;
const DEFAULT_RULES = [["udp", "8472"], ["tcp", "10250"], ["tcp", "2379-2380"]].map(([protocol, port]) =>     // node to node traffic, not for the internet
    ({direction: "in", allow: "false", protocol, ip: "*", port}));

const STATUS_COMMAND = `NODES=$(k3s kubectl get nodes --no-headers --request-timeout=10s) && echo "KD_READY=$(echo "$NODES" | awk '$2 ~ /^Ready/' | wc -l)"
    echo "KD_INSTALL=$(systemctl is-active kd-k3s)"`;     // kd-k3s is k8sNode.sh, active until k3s is installed

/**
 * Runs fn(run) and turns its message or error into a command result. run(cmd, ...args) executes
 * a Kloudust command and throws if it fails.
 */
exports.runSafely = async (consoleHandlers, fn) => {
    const run = async (cmd, ...args) => {
        const cmdParams = args.map(String); cmdParams.consoleHandlers = consoleHandlers;
        const result = await require(`${KLOUD_CONSTANTS.CMDDIR}/${cmd}.js`).exec(cmdParams);
        if (!result?.result) throw new Error(`${cmd} ${args[0]} failed, stopping.`);
        return result;
    }
    run.consoleHandlers = consoleHandlers;
    try {const out = await fn(run); consoleHandlers.LOGINFO(out); return {...CMD_CONSTANTS.TRUE_RESULT(out), stdout: out, stderr: ""};}
    catch (err) {consoleHandlers.LOGERROR(err.message); return CMD_CONSTANTS.FALSE_RESULT(err.message);}
}

/** @returns The normalized cluster name, throws if it is invalid */
exports.checkName = name_raw => {
    const name = (name_raw||"").trim().toLowerCase();
    if (!NAME_PATTERN.test(name)) throw new Error("The cluster name must be 1 to 10 letters or digits. Nothing was changed.");
    return name;
}

/** Creates the cluster's Vnet and VMs, the master first. If a VM fails, the cluster is rolled back. @returns The result message */
exports.createCluster = async (run, name, workers, adminpass, size, image, adminid_raw) => {
    const count = _checkWorkers(workers), adminid = (adminid_raw||"").trim();
    if (await _getCluster(name)) throw new Error(`Kubernetes cluster ${name} exists already. Nothing was changed.`);
    if (!ADMIN_PATTERN.test(adminid)) throw new Error("The admin user must start with a letter and use only a-z, 0-9, _ and -. Nothing was changed.");
    if (!image) throw new Error("An image is needed. Nothing was changed.");
    const {password, note} = _getPassword(adminpass, adminid);

    const info = {token: _newToken(), servertoken: _newToken(), subnet: await _getFreeSubnet(), image, size: SIZES[size] ? size : "vsmall", adminid};
    if (!await dbAbstractor.addService(name, VM_TYPE_K8S, info)) throw new Error(`Database error adding Kubernetes cluster ${name}. Nothing was changed.`);
    try {await run("createVnet", _names(name).vnet, `Kubernetes cluster ${name}`);}     // it can be someone else's Vnet, so don't delete it
    catch (err) {await dbAbstractor.deleteService(name, VM_TYPE_K8S); throw err;}
    try {
        await _createNode(run, name, 0, info, password);
        await _allSettled(Array.from({length: count}, (_, i) => _createNode(run, name, i+1, info, password)));
    } catch (err) {
        await exports.deleteCluster(run, name).catch(_ => err.message += ` Cleanup also failed, delete cluster ${name}.`);
        throw err;
    }
    return `Kubernetes cluster ${name} created, its VMs are booting. Click Get Status in Cloud services in 2 to 3 minutes, then Setup.${note}`;
}

/**
 * Gives the nodes without a Vnet IP theirs, and the master a public IP and firewall if access is public.
 * Safe to run again. access and rules only matter until the master is set up. @returns The result message
 */
exports.setupCluster = async (run, name, access, rules_base64) => {
    const {nodes, info} = await _getExistingCluster(name), pending = nodes.filter(node => !node.setupdone);
    if (!pending.length) return `Kubernetes cluster ${name} is already set up.`;
    if (pending.some(node => !node.number) && ![PUBLIC, PRIVATE].includes(access)) throw new Error(`The access must be ${PUBLIC} or ${PRIVATE}. Nothing was changed.`);
    const rules = _getRules(rules_base64);
    await _allSettled(pending.map(node => _setupNode(run, name, node, info, access, rules))).catch(err => {err.message += " Run Setup again to finish."; throw err;});

    const publicIP = _publicIP((await _getCluster(name)).nodes.find(node => !node.number));
    return `Kubernetes cluster ${name} is set up, k3s finishes installing in about 5 minutes. API: https://${publicIP||_nodeIP(info.subnet, 0)}:6443` +
        (publicIP ? `. Get the kubeconfig with: scp ${info.adminid}@${publicIP}:kubeconfig.yaml .` :
            `, only reachable from Vnet ${_names(name).vnet}. The kubeconfig is /home/${info.adminid}/kubeconfig.yaml on ${_names(name).master}.`);
}

/**
 * Changes the number of workers. New ones use the lowest free numbers and the master's image, size, admin user
 * and token. The highest numbered ones are removed first. @returns The result message
 */
exports.scaleCluster = async (run, name, workers, adminpass) => {
    const count = _checkWorkers(workers), {info, workerNumbers} = await _getExistingCluster(name), {worker} = _names(name);
    if (count == workerNumbers.length) return `Kubernetes cluster ${name} already has ${count} workers.`;
    if (count < workerNumbers.length) return _removeWorkerVMs(run, name, workerNumbers.slice(count).map(worker));

    const {password, note} = _getPassword(adminpass, info.adminid);
    const newNumbers = []; for (let i = 1; workerNumbers.length + newNumbers.length < count; i++) if (!workerNumbers.includes(i)) newNumbers.push(i);
    await _allSettled(newNumbers.map(i => _createNode(run, name, i, info, password)));
    return `Kubernetes cluster ${name}: added ${newNumbers.map(worker).join(", ")}, the VMs are booting. Click Get Status in Cloud services in 2 to 3 minutes, then Setup.${note}`;
}

/** Removes the given worker VM. The master can't be removed. @returns The result message */
exports.removeWorker = async (run, name, workerVM) => {
    const {workerNumbers} = await _getExistingCluster(name), vm = (workerVM||"").trim().toLowerCase();
    if (!workerNumbers.map(_names(name).worker).includes(vm)) throw new Error(`${workerVM} is not a worker of Kubernetes cluster ${name}. Nothing was changed.`);
    return _removeWorkerVMs(run, name, [vm]);
}

/** Deletes the cluster's nodes, ruleset, Vnet and then its service, skipping whatever is already gone. Refuses if other VMs use the Vnet. @returns The result message */
exports.deleteCluster = async (run, name) => {
    const {vnet: vnetName, ruleset} = _names(name), cluster = await _getCluster(name);
    if (!cluster) throw new Error(`Kubernetes cluster ${name} not found. Nothing was changed.`);
    const otherVMs = (await dbAbstractor.getVMsForVnet(vnet.resolveVnetName(vnetName))).filter(vm => !cluster.nodes.some(node => node.name == vm));
    if (otherVMs.length) throw new Error(`Vnet ${vnetName} is also used by ${otherVMs.join(", ")}, detach it from them first. Nothing was changed.`);
    for (const node of cluster.nodes) await run("deleteVM", node.name_raw);
    if (await dbAbstractor.getFirewallRuleset(createFirewallRuleset.resolveRulesetName(ruleset))) await run("deleteFirewallRuleset", ruleset);
    if (await dbAbstractor.getVnet(vnet.resolveVnetName(vnetName))) await run("deleteVnet", vnetName);
    if (!await dbAbstractor.deleteService(name, VM_TYPE_K8S)) throw new Error(`Database error deleting Kubernetes cluster ${name}, delete it again.`);
    return `Kubernetes cluster ${name} deleted.`;
}

/** Checks if new nodes have booted, else the cluster's health by asking Kubernetes on the master. @returns {status, detail} */
exports.getClusterStatus = async (consoleHandlers, name) => {
    const cluster = await _getCluster(name), nodes = cluster?.nodes, master = nodes?.find(node => !node.number);
    if (!cluster) return {status: "error", detail: "the cluster was not found"};
    if (!master) return {status: "error", detail: "the master is missing"};
    const pending = nodes.filter(node => !node.setupdone); if (pending.length) return _getBootStatus(consoleHandlers, pending);

    const results = await _runInNode(consoleHandlers, master, STATUS_COMMAND, STATUS_WAIT_SECS);
    if (!results.result) return {status: "down", detail: "the master can't be reached"};

    const ready = results.stdout.match(/KD_READY=(\d+)/)?.[1], detail = `${ready} of ${nodes.length} nodes ready`;
    if (ready >= nodes.length) return {status: "healthy", detail};
    if (/KD_INSTALL=active/.test(results.stdout)) return {status: "installing"};
    return ready ? {status: "degraded", detail} : {status: "error", detail: "Kubernetes is not responding"};
}

/** Adds what listServices shows for a cluster, vms must have their private_ips and info is the cluster's. @returns The service */
exports.describeCluster = (service, info) => {
    const vms = service.vms.map(vm => {const number = _nodeNumber(service.name, vm); return {...vm, role: number ? WORKER : MASTER, setupdone: vm.private_ips.includes(_nodeIP(info.subnet, number))};}), setupdone = vms.every(vm => vm.setupdone);
    const isOld = (setupdone ? ["starting", "setupneeded"] : ["unknown", "installing", "healthy", "degraded"]).includes(service.status);    // saved before the last setup or scale
    return {...service, ...(isOld ? {status: setupdone ? "installing" : "starting", statusdetail: undefined} : {}), vms, setupdone, workers: vms.filter(vm => vm.role == WORKER).length,
        mastersetup: vms.some(vm => vm.role == MASTER && vm.setupdone)};
}

/** @returns {status, detail} - setupneeded once all the given nodes have finished booting */
async function _getBootStatus(consoleHandlers, nodes) {
    const checks = await Promise.all(nodes.map(async node => {
        const host = await dbAbstractor.getHostEntry(node.hostname);
        return host ? getVMReadiness.checkReadiness(node.name, host, consoleHandlers, BOOT_WAIT_SECS) : {};
    }));
    const stopped = nodes.filter((_, i) => checks[i].powerstate == CMD_CONSTANTS.VM_POWER_STATES.STOPPED);
    if (stopped.length) return {status: "down", detail: `${stopped.map(node => node.name_raw).join(", ")} stopped`};
    const booted = checks.filter(check => check.status).length;
    return booted == nodes.length ? {status: "setupneeded"} : {status: "starting", detail: `${booted} of ${nodes.length} new VMs booted`};
}

/** Runs the command inside the node as root, with the given stdin if any. @returns The xforge results */
async function _runInNode(consoleHandlers, node, command, waitSecs, stdin) {
    const host = await dbAbstractor.getHostEntry(node.hostname); if (!host) return {result: false};
    return await xforge({colors: KLOUD_CONSTANTS.COLORED_OUT, console: consoleHandlers,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        other: [host.hostaddress, host.rootid, host.rootpw, host.hostkey, host.port, `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/guestExec.sh`,
            node.name, Buffer.from(command).toString("base64"), stdin ? Buffer.from(stdin).toString("base64") : "-", waitSecs]});
}

/** @returns The lowest Vnet range none of the project's clusters use, eg 172.16.1 */
async function _getFreeSubnet() {
    const prefix = KLOUD_CONSTANTS.CONF.CLOUD_SERVICES_VMTYPES?.[VM_TYPE_K8S]?.SUBNET_PREFIX;
    const services = await dbAbstractor.listServices(); if (!services) throw new Error("Database error loading the clusters. Nothing was changed.");
    const used = services.filter(service => service.type == VM_TYPE_K8S).map(service => service.info.subnet);
    for (let subnet = 1; subnet <= MAX_SUBNET; subnet++) if (!used.includes(`${prefix}.${subnet}`)) return `${prefix}.${subnet}`;
    throw new Error("This project has no free network range for another Kubernetes cluster. Nothing was changed.");
}

/** Nodes are numbered, 0 is the master and workers start from 1 */
const _names = name => ({vnet: `k8s${name}`, master: `k8s${name}m1`, ruleset: `k8s${name}fw`, worker: i => `k8s${name}w${i}`});
const _nodeName = (name, i) => i ? _names(name).worker(i) : _names(name).master;
const _publicIP = node => (node.ips||"").split(",")[0].trim();
const _nodeIP = (subnet, i) => `${subnet}.${i ? 9+i : 3}`;
const _nodeNumber = (name, vm) => vm.name_raw == _names(name).master ? 0 : parseInt(vm.name_raw.slice(_names(name).worker("").length));

/** @returns {nodes, info, workerNumbers} - the cluster's VMs with their number, ip and setupdone, its info, sorted worker numbers. Null if not found */
async function _getCluster(name) {
    const service = await dbAbstractor.getService(name, VM_TYPE_K8S); if (!service) return null;
    const nodes = []; for (const vm of service.vms) {
        const number = _nodeNumber(name, vm), ip = _nodeIP(service.info.subnet, number);
        nodes.push({...vm, number, ip, setupdone: (await dbAbstractor.getVMPrivateIPs(vm.name)).includes(ip)});}
    return {nodes, info: service.info, workerNumbers: nodes.map(node => node.number).filter(i => i).sort((a, b) => a - b)};
}

async function _getExistingCluster(name) {
    const cluster = await _getCluster(name);
    if (!cluster) throw new Error(`Kubernetes cluster ${name} not found. Nothing was changed.`);
    if (!cluster.nodes.some(node => !node.number)) throw new Error(`The master of Kubernetes cluster ${name} is missing, it can only be deleted. Nothing was changed.`);
    return cluster;
}

function _checkWorkers(workers) {
    const count = parseInt(workers);
    if (!(count >= 1 && count <= MAX_WORKERS)) throw new Error(`The number of workers must be 1 to ${MAX_WORKERS}. Nothing was changed.`);
    return count;
}

/** @returns The firewall rules from base64 encoded JSON, or the default ones if blank */
function _getRules(rules_base64) {
    if (!rules_base64) return DEFAULT_RULES;
    try {const rules = JSON.parse(Buffer.from(rules_base64, "base64").toString("utf8")); if (Array.isArray(rules)) return rules;} catch {}
    throw new Error("Bad firewall rules. Nothing was changed.");
}

function _getPassword(adminpass, adminid) {
    if (adminpass && !PASSWORD_PATTERN.test(adminpass)) throw new Error("The admin password must be 8+ characters of letters, digits and . _ + = @ - only. Nothing was changed.");
    if (adminpass) return {password: adminpass, note: ""};
    const password = crypto.randomBytes(8).toString("hex");
    return {password, note: ` Generated admin password for user ${adminid} on the new nodes: ${password}`};
}

const _newToken = _ => crypto.randomBytes(16).toString("hex");

async function _createNode(run, name, i, info, password) {
    const vmName = _nodeName(name, i), [cores, memory, disk] = SIZES[info.size];
    await run("createVM", vmName, `Kubernetes ${name} ${i ? WORKER : MASTER}`, cores, memory, disk, _names(name).vnet, info.image,
        _getCloudInit(vmName, i, info, password), "false", "", "", "", VM_TYPE_K8S, "", "", "", name);
}

/** Each step is skipped if already done, so a failed setup can be run again */
async function _setupNode(run, name, node, info, access, rules) {
    const {vnet: vnetName, ruleset} = _names(name), vmName = node.name_raw;
    if (!(await run("getVMReadiness", vmName)).status) throw new Error(`${vmName} has not finished booting.`);
    const tokens = `AGENT_TOKEN=${info.token}\n` + (node.number ? "" : `SERVER_TOKEN=${info.servertoken}\n`);
    const saveClusterID = node.number ? "" : ` && echo ${crypt.encrypt(JSON.stringify({id: node.serviceid, servertoken: info.servertoken}))} > /etc/kloudust/cluster.enc`;
    if (!(await _runInNode(run.consoleHandlers, node, `umask 077; mkdir -p /etc/kloudust; cat > /etc/kloudust/k3s.tokens${saveClusterID}`, TOKENS_WAIT_SECS, tokens)).result) throw new Error(`Unable to send the k3s tokens to ${vmName}.`);
    if (!node.number && (access == PUBLIC || _publicIP(node))) {     // it can have a public IP already, from a failed setup
        if (!_publicIP(node)) await _assignIP(run, "assignIPToVM", vmName, "");
        if (rules.length && !(await dbAbstractor.getVMFirewalls(node.name)).includes(createFirewallRuleset.resolveRulesetName(ruleset))) {
            await run("createFirewallRuleset", ruleset, `Kubernetes ${name} master`, JSON.stringify(rules), "true");
            await run("applyFirewallRuleset", vmName, ruleset);
        }
    }
    await _assignIP(run, "assignVnetIP", vmName, node.ip, vnetName);
    if (!(await dbAbstractor.getVMPrivateIPs(node.name)).includes(node.ip))      // assignVnetIP succeeds even if the VM's network card wasn't configured
        throw new Error(`The Vnet IP could not be configured in ${vmName}.`);
}

async function _assignIP(run, cmd, ...args) {
    for (let attempt = 1; ; attempt++) try {return await run(cmd, ...args);}
        catch (err) {if (attempt == ASSIGN_IP_ATTEMPTS) throw err;}
}

/** Stops the workers gracefully so their pods move to other nodes, then deletes them */
async function _removeWorkerVMs(run, name, vmNames) {
    for (const vmName of vmNames) await run("powerOpVM", vmName, "stop").catch(_ => {});
    await new Promise(resolve => setTimeout(resolve, SHUTDOWN_WAIT_MS));
    for (const vmName of vmNames) await run("deleteVM", vmName);
    return `Kubernetes cluster ${name}: removed ${vmNames.join(", ")}. They drop out of kubectl get nodes within about 15 minutes.`;
}

/** Waits for all, then throws the first failure, so a rollback starts only after every createVM has finished */
async function _allSettled(promises) {
    const failed = (await Promise.allSettled(promises)).find(result => result.status == "rejected");
    if (failed) throw failed.reason;
}

/** @returns k8sNode.sh with the variables it needs added on top */
function _getNodeScript(i, info) {
    const {K3S_MIRROR = "", K3S_VERSION = ""} = KLOUD_CONSTANTS.CONF.CLOUD_SERVICES_VMTYPES?.[VM_TYPE_K8S] || {};
    if (K3S_MIRROR && !K3S_VERSION) throw new Error("K3S_MIRROR is set, so K3S_VERSION must be an exact version.");
    const variables = {ROLE: i ? "agent" : "server", NODE_IP: _nodeIP(info.subnet, i), MASTER_IP: _nodeIP(info.subnet, 0),
        ADMIN: info.adminid, K3S_VERSION, K3S_MIRROR};
    return `#!/bin/bash\n${Object.entries(variables).map(([key, value]) => `${key}="${value}"\n`).join("")}` +
        fs.readFileSync(`${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/k8sNode.sh`, "utf8");
}

function _getCloudInit(vmName, i, info, password) {
    const script = Buffer.from(_getNodeScript(i, info)).toString("base64");
    return "{" + [      // on one line without double quotes, as createVM.sh also saves it in the VM's metadata
        `system_info: {default_user: {name: '${info.adminid}', home: /home/${info.adminid}, sudo: 'ALL=(ALL) NOPASSWD:ALL'}}`,
        `password: '${password}', chpasswd: {expire: false}, ssh_pwauth: true`,
        `hostname: ${vmName}, fqdn: ${vmName}, packages: [qemu-guest-agent]`,
        `write_files: [{path: /root/kd-k3s.sh, permissions: '0700', encoding: b64, content: ${script}}]`,
        "runcmd: [[bash, -lc, 'systemctl start qemu-guest-agent'], [systemd-run, --unit=kd-k3s, bash, /root/kd-k3s.sh]]"
    ].join(", ") + "}";
}
