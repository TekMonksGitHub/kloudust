/** 
 * dbAbstractor.js - All DB queries for Kloudust. Role enforcement is
 * embedded here as well via calls to role enforcer.
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const path = require("path");
const kdutils = require(`${KLOUD_CONSTANTS.LIBDIR}/utils.js`);
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const crypt = require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/crypt.js`);
const monkshubridge = require(`${KLOUD_CONSTANTS.LIBDIR}/monkshubridge.js`);
const jsonxparser = require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/jsonx.js`);
const dbschema = jsonxparser.parseFileSync(`${KLOUD_CONSTANTS.DBDIR}/kd_dbschema.jsonx`);

const KLOUDUST_MAIN_DBFILE = KLOUD_CONSTANTS.CONF.DB_CONNECT_INFO || path.resolve(`${KLOUD_CONSTANTS.ROOTDIR}/db/kloudust.db`);

/** Inits the module */
exports.initAsync = async function() { KLOUD_CONSTANTS.env.db = await _initMonkshuGlobalAndGetDBModuleAsync(); }

/** 
 * @return The total number of users in the cloud database 
 * */
exports.getUserCount = async _ => {
    const user_count = (await _db().getQuery("select * from users"))?.length||0;
    if (user_count == 0) return user_count; // this is a special case when the Kloud has no users at all
    
    // if we have users already then we must lookup the role permissions
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource)) {_logUnauthorized(); return false;}
    else return user_count;
}

/**
 * Returns all registered hosts.
 * @return All registered hosts.
 */
exports.getHosts = async _ => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }

    const query = "select * from hosts";
    const resources = await _db().getQuery(query, []);
    if ((!resources) || (!resources.length)) return null; else return resources;
}

/**
 * Adds the given host to the catalog, if it exists, it will delete and reinsert it. 
 * Hosts are never tied to any project, org or entity and owned by the entire cloud.
 * @param {string} hostname The hostname which is any identifiable name for the host
 * @param {string} hostaddress The host IP or DNS address
 * @param {string} type The host type
 * @param {string} rootid The host's admin user id
 * @param {string} rootpw The host's admin password
 * @param {string} hostkey The hostkey
 * @param {number} port The SSH port for the host
 * @param {number} cores The cores
 * @param {number} memory The memory
 * @param {number} disk The disk
 * @param {number} networkspeed The networkspeed
 * @param {string} processor The processor
 * @param {string} processor The processor architecture eg amd64
 * @param {number} sockets The sockets
 * @param {boolean} encrypt_inter_host_traffic Encrypt inter-host traffic
 * @param {string} cpumodel The highest CPU model family the host can run, see cpumodels.js
 * @return true on success or false otherwise
 */
exports.addHostToDB = async (hostname, hostaddress, type, rootid, rootpw, hostkey, port, cores, memory, disk, networkspeed, 
        processor, processor_architecture, sockets, encrypt_inter_host_traffic=false, cpumodel="") => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false;}

    const rootpw_encrypted = crypt.encrypt(rootpw);
    const query = "replace into hosts(hostname, hostaddress, type, rootid, rootpw, hostkey, port, cores, memory, disk, networkspeed, processor, processorarchitecture, sockets, encryptinterhosttraffic, cpumodel) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    return await _db().runCmd(query, [hostname, hostaddress, type, rootid, rootpw_encrypted, hostkey, port, cores, memory, 
        disk, networkspeed, processor, processor_architecture, sockets, encrypt_inter_host_traffic ? 1 : 0, cpumodel]);
}

/**
 * Records the detected CPU model family for a host. Used to backfill hosts added
 * before CPU models were tracked. Project level lookup access is enough as the
 * value always comes from detecting the host hardware, never from user input.
 * @param {string} hostname The hostname
 * @param {string} cpumodel The CPU model family
 * @return true on success or false otherwise
 */
exports.updateHostCPUModel = async (hostname, cpumodel) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }

    const query = "update hosts set cpumodel = ? where hostname = ? collate nocase";
    return await _db().runCmd(query, [cpumodel, hostname]);
}

/**
 * Deletes the given host from the catalog, with its shared storage entries. Only cloud admin can delete hosts.
 * @param {string} hostname The hostname
 * @return true on success or false otherwise
 */
exports.deleteHostFromDB = async (hostname) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false; }

    return await _db().runTransaction([
        {cmd: "delete from hosts where hostname = ? collate nocase", params: [hostname]},
        {cmd: "delete from hoststorage where hostname = ? collate nocase", params: [hostname]}
    ]);
}

/**
 * Adds a shared storage (NAS or SAN) to the cloud, hosts are then added to it by its ID. Only cloud admin can do this.
 * @param {string} id The storage ID
 * @param {string} type The storage type - nfs, cifs or iscsi
 * @param {string} address The storage server IP or DNS
 * @param {string} path The export path (NFS), share name (CIFS) or target IQN (iSCSI)
 * @param {string} userid The storage login ID (CIFS, or iSCSI CHAP)
 * @param {string} password The storage password (CIFS, or iSCSI CHAP), stored encrypted
 * @return true on success or false otherwise
 */
exports.addSharedStorageToDB = async (id, type, address, path, userid, password) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false;}

    const query = "insert into sharedstorage(id, type, address, path, userid, password) values (?,?,?,?,?,?)";
    return await _db().runCmd(query, [id, type, address, path, userid||"", password ? crypt.encrypt(password) : ""]);
}

/**
 * Returns the shared storages added to the cloud, without their login details
 * @return [{id, type, address, path}] or false on errors
 */
exports.getSharedStorages = async _ => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource)) {_logUnauthorized(); return false; }

    return await _db().getQuery("select id, type, address, path from sharedstorage order by timestamp", []);
}

/**
 * Returns the given shared storage
 * @param {string} id The storage ID
 * @return {id, type, address, path, userid, password} or null if not found
 */
exports.getSharedStorage = async id => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }

    const storage = await _db().getQuery("select id, type, address, path, userid, password from sharedstorage where id = ?", [id]);
    if (!storage || !storage.length) return null;

    if (storage[0].password) storage[0].password = crypt.decrypt(storage[0].password);
    return storage[0];
}

/**
 * Adds or replaces the shared storage entry for the given host. Only cloud admin can do this.
 * @param {string} hostname The hostname
 * @param {string} storageid The ID of the shared storage it mounts, hosts with the same ID share the storage
 * @param {number} disk Optional, the storage size in bytes, saved as the host's disk size as its VMs now use the storage
 * @param {number} nodenum Optional, the host's OCFS2 node number (iSCSI only)
 * @param {string} nodename Optional, the host's system name, its OCFS2 node name (iSCSI only)
 * @return true on success or false otherwise
 */
exports.addHostStorageToDB = async (hostname, storageid, disk, nodenum, nodename) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false;}

    return await _db().runTransaction([
        {cmd: "replace into hoststorage(hostname, storageid, storagenodenum, storagenodename) values (?,?,?,?)",
            params: [hostname, storageid, nodenum ?? null, nodename || null]},
        {cmd: "update hosts set disk = ifnull(?, disk) where hostname = ? collate nocase", params: [disk || null, hostname]}
    ]);
}

/**
 * Returns the ID the given shared storage was added under. iSCSI storage is matched by its target IQN alone,
 * as a target can be reached at more than one address.
 * @param {string} type The storage type - nfs, cifs or iscsi
 * @param {string} address The storage server IP or DNS
 * @param {string} path The export path (NFS), share name (CIFS) or target IQN (iSCSI)
 * @return The storage ID, or null if the storage was not added yet
 */
exports.getSharedStorageID = async (type, address, path) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }

    const storage = await _db().getQuery(`select id from sharedstorage where type = ? and path = ? and
        (type = 'iscsi' or address = ? collate nocase)`, [type, path, address]);
    return storage && storage.length ? storage[0].id : null;
}

/**
 * Returns the hosts on the given iSCSI shared storage, they share its disk as one OCFS2 cluster
 * @param {string} storageid The storage ID
 * @return [{hostname, hostaddress, nodenum, nodename}] or false on errors
 */
exports.getISCSIStorageNodes = async storageid => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }

    return await _db().getQuery(`select h.hostname, h.hostaddress, hs.storagenodenum as nodenum, hs.storagenodename as nodename
        from hoststorage hs join hosts h on h.hostname = hs.hostname collate nocase where hs.storageid = ?`, [storageid]);
}

/**
 * Claims the given shared storage for a host joining its OCFS2 cluster. Only one host may join at a time, as each picks
 * its node number from the hosts already on the storage. The same host can claim it again, e.g. to retry after a crash,
 * and a claim older than a day is from a crashed run and is taken over. Only cloud admin can do this.
 * @param {string} storageid The storage ID
 * @param {string} hostname The host joining
 * @return The host holding the claim afterwards, the given one if claimed, or false on errors
 */
exports.claimSharedStorageJoin = async (storageid, hostname) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false;}

    const now = Date.now();   // one atomic update, so of two hosts claiming at once only one gets it
    if (!await _db().runCmd(`update sharedstorage set joininghost = ?, joiningsince = ? where id = ? and
            (joininghost is null or joininghost = ? collate nocase or joiningsince < ?)`, [hostname, now, storageid, hostname, now-86400000])) return false;
    const storage = await _db().getQuery("select joininghost from sharedstorage where id = ?", [storageid]);
    return storage && storage.length ? storage[0].joininghost : false;
}

/**
 * Releases the claim of the given host on the given shared storage, see claimSharedStorageJoin
 * @param {string} storageid The storage ID
 * @param {string} hostname The host that joined
 * @return true on success or false otherwise
 */
exports.releaseSharedStorageJoin = async (storageid, hostname) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false;}

    return await _db().runCmd(`update sharedstorage set joininghost = null, joiningsince = null
        where id = ? and joininghost = ? collate nocase`, [storageid, hostname]);
}

/**
 * Returns the shared storage (NAS or SAN) entry for the given host.
 * @param {string} hostname The hostname
 * @return {hostname, nodenum, nodename, id, type, address, path, userid, password} or null if the host has no shared storage
 */
exports.getHostStorage = async hostname => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }

    const storage = await _db().getQuery(`select hs.hostname, hs.storagenodenum as nodenum, hs.storagenodename as nodename, t.id, t.type,
        t.address, t.path, t.userid, t.password from hoststorage hs join sharedstorage t on t.id = hs.storageid where hs.hostname = ? collate nocase`, hostname);
    if (!storage || !storage.length) return null;

    if (storage[0].password) storage[0].password = crypt.decrypt(storage[0].password);
    return storage[0];
}

/**
 * Sets the latest synced timestamp for the host
 * @param {string} hostname The hostname to update the entry for
 * @param {number} timestamp The sync timestamp value to set
 * @returns true on success or false otherwise
 */
exports.updateHostSynctime = async(hostname, timestamp) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false; }

    const query = "update hosts set synctimestamp = ? where hostname = ? collate nocase";
    return await _db().runCmd(query, [timestamp, hostname]);
}

/**
 * Returns all hosts matching the given processor architecture.
 * @param {string} processor_architecture The processor architecutre, eg amd64
 * @returns The matching hosts or null on error or empty array if nothing found
 */
exports.getHostsMatchingProcessorArchitecture = async(processor_architecture) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource)) {_logUnauthorized(); return false; }

    const query = "select * from hosts where processorarchitecture=? collate nocase";
    const hosts = await _db().getQuery(query, [processor_architecture]);
    if (hosts && hosts.length) for (const host of hosts) host.rootpw = crypt.decrypt(host.rootpw);
    return hosts;
}

/**
 * Adds the given host resources to the tracking DB
 * @param {string} name Unique name
 * @param {string} uri Download URL usually
 * @param {string} processor_architecture The processor architecture eg amd64
 * @param {string} description Description 
 * @param {string} extra Extra information 
 * @param {string} type The resource type
 * @returns true on success or false otherwise
 */
exports.addHostResource = async (name, uri, processor_architecture, description, extra, type) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false; }

    const query = "replace into hostresources(name, uri, processorarchitecture, description, extrainfo, type) values (?,?,?,?,?,?)";
    return await _db().runCmd(query, [name, uri, processor_architecture, description, extra, type]);
}

/**
 * Adds the given Org data to the tracking DB
 * @param {string} org  org name
 * @param {string} data org data
 * @param {string} type data type - eg: orgresource, orgsettings, etc
 * @returns true on success or false otherwise
 */
exports.addOrgData = async (org, data, type) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_org_data)) {_logUnauthorized(); return false; }

    const query = "insert into orgdata(org, data, type) values (?,?,?)";
    return await _db().runCmd(query, [org, data, type]);
}

/**
 * Adds the given resource to the tracking DB
 * @param {string} org org name
 * @param {string} name Unique name
 * @param {string} uri Download URL usually
 * @param {string} processor_architecture The processor architecture eg amd64
 * @param {string} description Description 
 * @param {string} extra Extra information 
 * @param {string} type Type of image
 * @returns true on success or false otherwise
 */
exports.addOrgResource = async (org, name, uri, processorarchitecture, description, extrainfo, type) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_org_data)) {_logUnauthorized(); return false; }

    const data = JSON.stringify({name, uri, processorarchitecture, description, extrainfo, type});
    const query = "insert into orgdata(org, data, type) values (?,?,?)";
    return await _db().runCmd(query, [org, data, 'orgresource']);
}

/**
 * Deletes the given resource from the tracking DB
 * @param {string} org  org name
 * @param {string} name resource name
 * @returns true on success or false otherwise
 */
exports.deleteOrgResourceForProject = async (org, name) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_org_data)) {_logUnauthorized(); return false; }

    const query = "delete from orgdata where org=? and type='orgresource' and data ->> '$.name'=?;";
    return await _db().runCmd(query, [org, name]);
}

/**
 * Returns the given Org resources for org/cloud admin
 * @param {string} org org name
 * @return org resources array on success or null otherwise
 */
exports.getOrgResources = async org => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_org_data)) {_logUnauthorized(); return false; }

    const query = "select json_group_array(json(data)) from orgdata where org=? and type='orgresource';";
    const rows = await _db().getQuery(query, [org]);
    if (!rows) return null;
    return rows[0] ? JSON.parse(rows[0]["json_group_array(json(data))"]) : null;
}

/**
 * Returns the given Org resource for the specified org and image name
 * @param {string} org org name
 * @param {string} name resource name
 * @returns org resource object on success or null otherwise
 */
exports.getOrgResourceForProject = async (org, name) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_org_data)) {_logUnauthorized(); return false; }
    
    const query = "select data from orgdata where org=? and type='orgresource' and data ->> '$.name'=?;";
    const rows =  await _db().getQuery(query, [org, name]);
    if (!rows) return null;
    return rows[0] ? JSON.parse(rows[0]["data"]) : null;
}

/**
 * Returns the given host resource for cloud admin
 * @param {string} name The resource name
 * @return host resource object on success or null otherwise
 */
exports.getHostResource = async name => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource)) {_logUnauthorized(); return false; }
    const query = "select * from hostresources where name=? collate nocase";
    const resources = await _db().getQuery(query, [name]);
    if ((!resources) || (!resources.length)) return null; else return resources[0];
}

/**
 * Returns the given host resource for project
 * @param {string} name The resource name
 * @param {string} type The resource type
 * @return host resource object on success or null otherwise
 */
exports.getHostResourceForProject = async (name, type) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }

    const query = type?"select * from hostresources where name=? collate nocase and type = ? collate nocase":
        "select * from hostresources where name=? collate nocase";
    const resources = await _db().getQuery(query, type?[name,type]:[name]);
    if ((!resources) || (!resources.length)) return null; else return resources[0];
}

/**
 * Returns all registered host resources of a given type.
 * @param type The type of resource
 * @return All registered host resources or null on errors.
 */
exports.getHostResources = async type => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }

    const query = type?"select * from hostresources where type = ? collate nocase":"select * from hostresources";
    const resources = await _db().getQuery(query, type?[type]:[]);
    if ((!resources) || (!resources.length)) return null; else return resources;
}

/**
 * Deletes the given host resource. Only cloud admin can delete hosts.
 * @param {string} name The resource name
 * @return true on success or false otherwise
 */
exports.deleteHostResource = async (name) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false; }

    const query = "delete from hostresources where name = ? collate nocase";
    return await _db().runCmd(query, [name]);
}

/**
 * Returns the host entry object for the given hostname. Any valid project user
 * is authorized as VMs and other resources need host entry to access the hosting
 * server for them.
 * @param {string} hostname The host name
 * @return {hostname, rootid, rootpw, hostkey} or null
 */
exports.getHostEntry = async hostname => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }

    const hosts = await _db().getQuery("select * from hosts where hostname = ? collate nocase", hostname);
    if (!hosts || !hosts.length) return null;

    hosts[0].rootpw = crypt.decrypt(hosts[0].rootpw);  // decrypt the password
    return hosts[0];
}

/**
 * Returns the host with the most available resources matching the given requirements.
 * @param {number} vcpu - The required number of VCPUs
 * @param {number} ram - The required available RAM in bytes
 * @param {number} disk - The required available disk space in bytes
 * @param {string} arch - The required processor architecture of the host (e.g. 'x86_64', 'arm64')
 * @param {object} factors - Overcommit multiplication factors
 * @param {number} [factors.cpu_factor=1] - CPU overcommit factor (e.g. 1.5 = 50% overcommit)
 * @param {number} [factors.mem_factor=1] - Memory overcommit factor
 * @returns {Promise<{host_info_object}|null>} Best matching host or null if none found
 */
exports.getAvailableHostInfo = async (vcpu, ram, disk, arch, factors) => {
    const host = await exports.getAvailableHost(vcpu, ram, disk, arch, factors);
    if (host) return exports.getHostEntry(host.hostname); else return null;
}

/**
 * Returns the host with the most available resources matching the given requirements.
 * @param {number} vcpu - The required number of VCPUs
 * @param {number} ram - The required available RAM in bytes
 * @param {number} disk - The required available disk space in bytes
 * @param {string} arch - The required processor architecture of the host (e.g. 'x86_64', 'arm64')
 * @param {object} factors - Overcommit multiplication factors
 * @param {number} [factors.cpu_factor=1] - CPU overcommit factor (e.g. 1.5 = 50% overcommit)
 * @param {number} [factors.mem_factor=1] - Memory overcommit factor
 * @returns {Promise<{hostname: string, free_cpu: number, free_ram: number, free_disk: number}|null>} Best matching host or null if none found
 */
exports.getAvailableHost = async (vcpu, ram, disk, arch, factors) => {
    const hosts = await exports.getAvailableHosts(vcpu, ram, disk, arch, factors);
    if (!hosts) return null;
    return hosts[0] || null;
}

/**
 * Returns all hosts with available resources matching the given requirements, ranked by headroom.
 * @param {number} vcpu - The required number of VCPUs
 * @param {number} ram - The required available RAM in bytes
 * @param {number} disk - The required available disk space in bytes
 * @param {string} arch - The required processor architecture of the host (e.g. 'x86_64', 'arm64')
 * @param {object} factors - Overcommit multiplication factors
 * @param {number} [factors.cpu_factor=1] - CPU overcommit factor (e.g. 1.5 = 50% overcommit)
 * @param {number} [factors.mem_factor=1] - Memory overcommit factor
 * @returns {Promise<Array<{hostname: string, free_cpu: number, free_ram: number, free_disk: number}>|false>} 
 *          Ranked list of matching hosts (best first), or false if unauthorized
 */
exports.getAvailableHosts = async (vcpu, ram, disk, arch, factors) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return false; }
    const org = roleman.getCurrentOrg(); 
    const isOrgUsingReservedHosts = await _db().getQuery('select count(*) as count from hosts where org = ? collate nocase', [org]);
    const orgMatch = isOrgUsingReservedHosts[0].count ? org : '*';
    // hosts on the same shared storage share its space, so count the disks of the VMs on all of them
    const usedDiskSQL = `CASE WHEN hs.storageid IS NULL THEN IFNULL(SUM(v.disk), 0) ELSE (SELECT IFNULL(SUM(sv.disk), 0)
        FROM vms sv JOIN hoststorage shs ON shs.hostname = sv.hostname COLLATE NOCASE WHERE shs.storageid = hs.storageid) END`;

    const query = `
        WITH host_usage AS (
            SELECT 
                h.hostname,
                h.cores  * ${factors.cpu_factor||1}         AS total_cpu,
                h.memory * ${factors.mem_factor||1}         AS total_ram,
                h.disk                                      AS total_disk,
                IFNULL(SUM(v.cpus), 0)                      AS used_cpu,
                IFNULL(SUM(v.memory), 0)                    AS used_ram,
                ${usedDiskSQL}                      AS used_disk
            FROM hosts h
            LEFT JOIN hoststorage hs ON hs.hostname = h.hostname COLLATE NOCASE    -- a host has one shared storage at most
            LEFT JOIN vms v ON v.hostname = h.hostname
            WHERE h.processorarchitecture = ?
            AND h.org = ? COLLATE NOCASE
            GROUP BY h.hostname
        ),
        host_free AS (
            SELECT
                hostname,
                total_cpu  - used_cpu   AS free_cpu,
                total_ram  - used_ram   AS free_ram,
                total_disk - used_disk  AS free_disk
            FROM host_usage
        )
        SELECT hostname, free_cpu, free_ram, free_disk
        FROM host_free
        WHERE free_cpu  >= ?
          AND free_ram  >= ?
          AND free_disk >= ?
        ORDER BY free_cpu DESC, free_ram DESC, free_disk DESC;`;

    const hosts = await _db().getQuery(query, [arch, orgMatch, vcpu, ram, disk]);
    return hosts;
}

/**
 * Adds the given VM to the catalog.
 * @param {string} name The VM name
 * @param {string} description The VM description
 * @param {string} hostname The hostname
 * @param {string} arch The processor architecture for the VM 
 * @param {string} os The OS
 * @param {integer} cpus The CPU
 * @param {integer} memory The memory in bytes
 * @param {string} disks The disks object with size in bytes
 * @param {string} creation_cmd The VM creation command
 * @param {string} name_raw The VM name raw 
 * @param {string} vmtype The VM type
 * @param {string} ip The VM IPs, default is empty
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @param {string} powerstate The power state for a new VM row, one of CMD_CONSTANTS.VM_POWER_STATES, default is UNKNOWN. Ignored on update.
 * @return true on success or false otherwise
 */
exports.addOrUpdateVMToDB = async (name, description, hostname, arch, os, cpus, max_cpus, memory, disks, creation_cmd="undefined",
        name_raw, vmtype, ips='', project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org(), powerstate=CMD_CONSTANTS.VM_POWER_STATES.UNKNOWN) => {

    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    let totaldisk = 0; for (const disk of disks) totaldisk += disk.size;

    const id = `${org}_${project}_${name}`;
    const query = "insert into vms (id, name, description, hostname, arch, org, projectid, os, cpus, max_cpus, memory, disk, disksjson, creationcmd, name_raw, vmtype, ips, powerstate, pslastchecked) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) \
        on conflict(id) do update set name=excluded.name, description=excluded.description, hostname=excluded.hostname, \
        arch=excluded.arch, org=excluded.org, projectid=excluded.projectid, os=excluded.os, cpus=excluded.cpus, max_cpus=excluded.max_cpus, memory=excluded.memory, \
        disk=excluded.disk, disksjson=excluded.disksjson, creationcmd=excluded.creationcmd, name_raw=excluded.name_raw, \
        vmtype=excluded.vmtype, ips=excluded.ips";
    return await _db().runCmd(query, [id, name, description, hostname, arch, org, _getProjectID(project, org), 
        os, cpus, max_cpus, memory, totaldisk, JSON.stringify(disks), creation_cmd, name_raw, vmtype, ips, powerstate, Date.now()]);
}

/**
 * Saves the VM's power state and the time it was checked.
 * @param {string} name The VM name
 * @param {string} powerstate The power state - one of CMD_CONSTANTS.VM_POWER_STATES
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return true on success or false otherwise
 */
exports.setVMPowerState = async (name, powerstate, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    return await _db().runCmd("update vms set powerstate = ?, pslastchecked = ? where id = ? collate nocase",
        [powerstate, Date.now(), `${org}_${project}_${name}`]);
}

/**
 * Adds the given router to the catalog.
 * @param {string} name The router name
 * @param {string} name_raw The router name raw 
 * @param {string} description The router description
 * @param {string} hostname The hostname
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return true on success or false otherwise
 */
exports.addOrUpdateRouterToDB = async (name, name_raw, description, hostname, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${name}`;
    const query = "replace into routers(id, name, name_raw, description, hostname, org, projectid) values (?,?,?,?,?,?,?)";
    return await _db().runCmd(query, [id, name, name_raw ,description, hostname, org, _getProjectID(project, org)]);
}

/**
 * Adds the given lb to the catalog.
 * @param {string} name The lb name
 * @param {string} name_raw The lb name raw 
 * @param {string} description The lb description
 * @param {string} frontend The lb fronted
 * @param {string} backends The lb backends
 * @param {string} hostname The hostname
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return true on success or false otherwise
 */
exports.addOrUpdateLoadBalancerToDB = async (name, name_raw, description, frontend, backends, hostname, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${name}`;
    const query = "replace into loadbalancers(id, name, name_raw, description, frontend, backends, hostname, org, projectid) values (?,?,?,?,?,?,?,?,?)";
    return await _db().runCmd(query, [id, name, name_raw, description, frontend, backends, hostname, org, _getProjectID(project, org)]);
}

/**
 * Returns the VM for the current user, org and project given its name. 
 * @param {string} name The VM Name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return VM object or null
 */
exports.getVM = async (name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const vmid = `${org}_${project}_${name}`, 
        results = await _db().getQuery("select * from vms where id = ? collate nocase", [vmid]);
    if ((!results) || (!results.length)) return null;
    
    const vm = results[0]; try {vm.disks = JSON.parse(vm.disksjson);} catch (err) {
        KLOUD_CONSTANTS.LOGERROR(`Unable to parse disks for VM ${vm.name}`); vm.disks = [];
    };
    return vm;
}

/**
 * Returns the router for the current user, org and project given its name. 
 * @param {string} name The router Name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return VM object or null
 */
exports.getRouter = async (name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const router_id = `${org}_${project}_${name}`, 
        results = await _db().getQuery("select * from routers where id = ? collate nocase", [router_id]);
    
    if ((!results) || (!results.length)) return null;
    return results[0];
}


/**
 * Returns the loadbalancer for the current user, org and project given its name. 
 * @param {string} name The loadbalancer Name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return VM object or null
 */
exports.getLoadBalancer = async (name, project = KLOUD_CONSTANTS.env.prj(), org = KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) { _logUnauthorized(); return false; }
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const lb_id = `${org}_${project}_${name}`,
        results = await _db().getQuery("select * from loadbalancers where id = ? collate nocase", [lb_id]);

    if ((!results) || (!results.length)) return null;
    return results[0];
}

/**
 * Renames the VM for the current user, org and project given its name. The VM's owning org can't be 
 * changed via this command. The renmaed VM belongs to the same org.
 * @param {string} name The VM name
 * @param {string} newname The VM new name
 * @param {string} newname_raw The VM new name raw
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @param {string} newproject The new project, if skipped is set to the original project
 * @return true on success or false otherwise
 */
exports.renameVM = async (name, newname, newname_raw, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org(), newproject) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org); 
        newproject = roleman.getNormalizedProject(newproject||project);

    const vm = await exports.getVM(name, project, org); if (!vm) return false;
    if (!await exports.addOrUpdateVMToDB(newname, vm.description, vm.hostname, vm.arch, vm.os, vm.cpus, vm.max_cpus, vm.memory, 
        JSON.parse(vm.disksjson), vm.creation_cmd, newname_raw, vm.vmtype, vm.ips, newproject, org)) return false;
    return await exports.deleteVM(name, project, org); 
}

/**
 * Deletes the VM for the current user, org and project given its name. Moves the object to the
 * recycle bin as well.
 * @param {string} name The VM Name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return true on success or false otherwise
 */
exports.deleteVM = async (name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const vm = await exports.getVM(name, project, org); if (!vm) return true; // doesn't exist in the DB anyways

    const vmid = `${org}_${project}_${name}`;
    const deletionResult = await _db().runCmd("delete from vms where id = ? collate nocase", [vmid]);
    if (deletionResult) if (!await this.addObjectToRecycleBin(vmid, vm, project, org)) 
        KLOUD_CONSTANTS.LOGWARN(`Unable to add VM ${name} to the recycle bin.`);
    if (deletionResult && !await _removeVMFromServices(vmid, `${org}_${project}_${vm.vmtype}_${vm.name_raw}`)) 
        KLOUD_CONSTANTS.LOGWARN(`Unable to remove VM ${name} from its Cloud Service.`);
    return deletionResult;
}

/** Deletes the service which is this VM, if it is one, and the VM's service links */
const _removeVMFromServices = async (vmid, serviceid) => 
    await _db().runCmd(`delete from services where id = ? collate nocase and id in 
        (select pk1 from relationships where pk2 = ? collate nocase and type = ?)`, [serviceid, vmid, CMD_CONSTANTS.SERVICE_VM_RELATION]) &&
    await _db().runCmd("delete from relationships where pk2 = ? collate nocase and type = ?", [vmid, CMD_CONSTANTS.SERVICE_VM_RELATION]);

/**
 * Adds a Cloud Service.
 * @param {string} name The service name, unique for its type in the project
 * @param {string} type The service type
 * @param {object} info What the service's type needs saved, stored encrypted. May have secrets so don't send it to the frontend
 * @param {string} cluster The name of the Kubernetes cluster it runs on, null if it doesn't run on one
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return true on success or false otherwise, including if it exists already
 */
exports.addService = async (name, type, info={}, cluster=null, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    return await _db().runCmd("insert into services (id, name, type, org, projectid, cluster, info) values (?,?,?,?,?,?,?)",
        [`${org}_${project}_${type}_${name}`, name, type, org, _getProjectID(project, org), cluster, crypt.encrypt(JSON.stringify(info))]);
}

/**
 * Links the given VM to the given Cloud Service.
 * @param {string} name The service name
 * @param {string} type The service type
 * @param {string} vm_name The VM name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return true on success or false otherwise
 */
exports.addVMToService = async (name, type, vm_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    return await exports.addOrUpdateRelationship(`${org}_${project}_${type}_${name}`, `${org}_${project}_${vm_name}`, CMD_CONSTANTS.SERVICE_VM_RELATION, true);
}

/**
 * Returns the Cloud Services of the project, each with its info parsed and its VM rows as vms.
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return The list of services or false on error
 */
exports.listServices = async (project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    const params = [_getProjectID(project, org), roleman.getNormalizedOrg(org)];

    const services = await _db().getQuery("select * from services where projectid = ? collate nocase and org = ? collate nocase", params);
    const vms = await _db().getQuery(`select vms.*, relationships.pk1 as serviceid from relationships join vms on vms.id = relationships.pk2 collate nocase 
        where relationships.type = ? and vms.projectid = ? collate nocase and vms.org = ? collate nocase`, [CMD_CONSTANTS.SERVICE_VM_RELATION, ...params]);
    if (!services || !vms) return false;
    return services.map(service => ({...service, info: JSON.parse(service.info.startsWith("{") ? service.info : crypt.decrypt(service.info)), vms: vms.filter(vm => vm.serviceid.toLowerCase() == service.id.toLowerCase())}));
}

/**
 * Returns the given Cloud Service, see listServices.
 * @param {string} name The service name
 * @param {string} type The service type
 * @return The service or null if not found
 */
exports.getService = async (name, type) => (await exports.listServices() || []).find(service => service.name == name && service.type == type) || null;

/**
 * Saves the Cloud Service's status and the time it was checked.
 * @param {string} name The service name
 * @param {string} type The service type
 * @param {string} status The status, see getServiceStatus
 * @param {string} detail More about the status, optional
 * @return true on success or false otherwise
 */
exports.setServiceStatus = async (name, type, status, detail) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}

    return await _db().runCmd("update services set status = ?, statusdetail = ?, statuschecked = ? where id = ? collate nocase",
        [status, detail||null, Date.now(), `${KLOUD_CONSTANTS.env.org()}_${KLOUD_CONSTANTS.env.prj()}_${type}_${name}`]);
}

/**
 * Deletes the given Cloud Service from the DB, but not its VMs.
 * @param {string} name The service name
 * @param {string} type The service type
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return true on success or false otherwise
 */
exports.deleteService = async (name, type, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${type}_${name}`;
    return await _db().runCmd("delete from relationships where pk1 = ? collate nocase and type = ?", [id, CMD_CONSTANTS.SERVICE_VM_RELATION]) &&
        await _db().runCmd("delete from services where id = ? collate nocase", [id]);
}

/**
 * Deletes the router for the current user, org and project given its name. Moves the object to the
 * recycle bin as well.
 * @param {string} name The Router Name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return true on success or false otherwise
 */
exports.deleteRouter = async (name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const router = await exports.getRouter(name, project, org); if (!router) return true; // doesn't exist in the DB anyways

    const router_id = `${org}_${project}_${name}`;
    const deletionResult = await _db().runCmd("delete from routers where id = ? collate nocase", [router_id]);
    if (deletionResult) if (!await this.addObjectToRecycleBin(router_id, router, project, org)) 
        KLOUD_CONSTANTS.LOGWARN(`Unable to add Router ${name} to the recycle bin.`);
    return deletionResult;
}

/**
 * Deletes the lb for the current user, org and project given its name. Moves the object to the
 * recycle bin as well.
 * @param {string} name The lb Name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @return true on success or false otherwise
 */
exports.deleteLoadBalancer = async (name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const lb = await exports.getLoadBalancer(name, project, org); if (!lb) return true; // doesn't exist in the DB anyways

    const lbid = `${org}_${project}_${name}`;
    const deletionResult = await _db().runCmd("delete from loadbalancers where id = ? collate nocase", [lbid]);
    if (deletionResult) if (!await this.addObjectToRecycleBin(lbid, lb, project, org)) 
        KLOUD_CONSTANTS.LOGWARN(`Unable to add Load Balancer ${name} to the recycle bin.`);
    return deletionResult;
}

/**
 * Changes hostname hosting the given VM. Only cloud admins can run this.
 * @param {string} name VM ID (getVM returns this)
 * @param {string} newHostname New hostname
 * @returns true on success or false otherwise
 */
exports.updateVMHost = async (vmid, newHostname) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false;}

    const updateResult = await _db().runCmd("update vms set hostname = ? where id = ? collate nocase", [newHostname, vmid]);
    return updateResult;
}

/**
 * Returns VMs for the given org and / or current project. All VMs for the current project
 * are returned if hostname is skipped. This is for project admins or project users.
 * @param {array} types The VM types
 * @param {string} org The org, if skipped is auto picked from the environment
 * @param {string} project The project, if skipped is auto picked from the environment if needed
 * @return The list of VMs
 */
exports.listVMsForOrgOrProject = async (types, org=KLOUD_CONSTANTS.env.org(), project) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    if (project) project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);
    if ((!project) && (!roleman.isOrgAdminLoggedIn()) && (!roleman.isOrgAdminLoggedIn())) project=KLOUD_CONSTANTS.env.prj();

    const projectid = _getProjectID(project, org), sqltypes = (Array.isArray(types)?types:[types]);
    const sqltypesPlaceholders = sqltypes.map(_=>"?").join(",");
    const returnAllVMTypes = types.length == 1 && types[0].trim() == "*";

    const query = returnAllVMTypes ? (project ? "select * from vms where projectid = ? collate nocase and org = ? collate nocase ":
            "select * from vms where org = ? collate nocase ") : 
        (project?`select * from vms where projectid = ? collate nocase and org = ? collate nocase and vmtype in (${sqltypesPlaceholders}) collate nocase `:
            `select * from vms where org = ? collate nocase and vmtype in (${sqltypesPlaceholders}) collate nocase`);

    const results = await _db().getQuery(query, returnAllVMTypes ? (project?[projectid,org]:[org]) : 
        (project?[projectid,org,...sqltypes]:[org,...sqltypes]));
    if (results) for (const vm of results) try {vm.disks = JSON.parse(vm.disksjson);} catch (err) {
        KLOUD_CONSTANTS.LOGERROR(`Unable to parse disks for VM ${vm.name}`); vm.disks = [];}
    return results;
}

/**
 * Returns routers for the given org and / or current project. 
 * @param {string} org The org, if skipped is auto picked from the environment
 * @param {string} project The project, if skipped is auto picked from the environment if needed
 * @return The list of routers
 */
exports.listRouters = async (project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    if (project) project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);
    const projectid = _getProjectID(project, org)
    const query = "select * from routers where projectid = ? collate nocase and org = ? collate nocase";
    const results = await _db().getQuery(query, [projectid, org]);
    return results;
}
/**
 * Returns lbs for the given org and / or current project. 
 * @param {string} org The org, if skipped is auto picked from the environment
 * @param {string} project The project, if skipped is auto picked from the environment if needed
 * @return The list of routers
 */
exports.listLoadBalancers = async (project = KLOUD_CONSTANTS.env.prj(), org = KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) { _logUnauthorized(); return false; }
    if (project) project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);
    const projectid = _getProjectID(project, org)
    const query = "select * from loadbalancers where projectid = ? collate nocase and org = ? collate nocase";
    const results = await _db().getQuery(query, [projectid, org]);
    return results;
}

/**
 * Returns VMs for the given host. All VMs are returned if hostname is skipped. 
 * This is for cloud admins.
 * @param {array} types The VM types
 * @param {string} hostname The host (optional)
 * @return The list of VMs
 */
exports.listVMsForCloudAdmin = async (types, hostname) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource)) {_logUnauthorized(); return false;}

    const sqltypes = (Array.isArray(types)?types:[types]), sqltypesPlaceholders = sqltypes.map(_=>"?").join(",");

    const returnAllVMTypes = types.length == 1 && types[0].trim() == "*";

    const query = returnAllVMTypes ? (hostname ? "select * from vms where hostname = ? collate nocase" : 
            "select * from vms") : 
        (hostname ? `select * from vms where hostname = ? collate nocase and vmtype in (${sqltypesPlaceholders}) collate nocase` : 
            `select * from vms where vmtype in (${sqltypesPlaceholders}) collate nocase`);

    const results = await _db().getQuery(query, 
        returnAllVMTypes ? (hostname?[hostname]: []) : (hostname?[hostname, ...sqltypes]:[...sqltypes]));
    if (results) for (const vm of results) try {vm.disks = JSON.parse(vm.disksjson);} catch (err) {
        KLOUD_CONSTANTS.LOGERROR(`Unable to parse disks for VM ${vm.name}`); vm.disks = [];}
    return results;
}

/** Every VM of every org with its project's name. No access check, only for the audit log's monthly baseline. */
exports.listAllVMs = _ => _db().getQuery("select vms.*, projects.name as project from vms left join projects on projects.id = vms.projectid collate nocase");

/** Latest row the current project has for the resource in the given table. No access check, only for the audit log. */
exports.getAuditState = async (table, name) => (await _db().getQuery(`select * from ${table} where instr(lower(id), ?) = 1 order by timestamp desc, rowid desc limit 1`,
    [`${KLOUD_CONSTANTS.env.org()}_${KLOUD_CONSTANTS.env.prj()}_${name}`.toLowerCase()]))?.[0];

/**
 * Adds the project to the DB if it doesn't exist for this org. Only admins
 * can add new projects.
 * @param {string} name The project name
 * @param {string} description The project description 
 * @param {string} orgIn The owning org, if skipped is auto detected 
 * @return true on success or false otherwise
 */
exports.addProject = async(name, description="", orgIn=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_org)) {_logUnauthorized(); return false;}
    const project = roleman.getNormalizedProject(name), org = roleman.getNormalizedOrg(orgIn), id = _getProjectID(project, org);
        
    if (!await exports.getProject(name)) return await _db().runCmd(
        "insert into projects (id, name, org, description) values (?,?,?,?)", [id, name, org, description]);
    else return true;
}

/**
 * Returns the currently logged in user's (or given user, if called by cloudadmin) projects.
 * @param {string} userid The user whose projects are needed, only cloudadmin can use this param.
 * @returns The currently logged in or the given user's projects.
 */
exports.getUserProjects = async userid => {
    if (userid && (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource))) {_logUnauthorized(); return false;}
    if (!userid) userid = KLOUD_CONSTANTS.env.userid();
    const query = "select * from projects where id in (select projectid from projectusermappings where userid=? collate nocase)";
    const results = await _db().getQuery(query, userid);
    return results || [];
}

/**
 * Returns the project or all if name is null. For users it returns
 * projects they are mapped to, and for admins it goes across org projects
 * @param {string} name Project name
 */
exports.getProject = async (name, org=KLOUD_CONSTANTS.env.org()) => {
    const userid = KLOUD_CONSTANTS.env.userid(), projectid = `${(name||"undefined").toLocaleLowerCase()}_${org}`;
    org = roleman.getNormalizedOrg(org); 

    let results;
    if (roleman.isCloudAdminLoggedIn() || roleman.isOrgAdminLoggedIn()) {
        if (name) results = await _db().getQuery("select * from projects where id=? collate nocase and org=? collate nocase", 
            [projectid, org]);
        else results = await _db().getQuery("select * from projects where org=? collate nocase)", [org]);
    }
    else {
        if (name) results = await _db().getQuery("select * from projects where id in \
            (select projectid from projectusermappings where userid=? collate nocase) collate nocase and name=? collate nocase", [userid,name]);
        else results = await _db().getQuery("select * from projects where id in \
            (select projectid from projectusermappings where userid=? collate nocase) collate nocase", [userid]);
    }

    return results && results.length ? results[0] : null;
}

/**
 * Deletes the current project from the DB for this org. Only admins can delete.
 * @param {string} name The project name - only honored for cloud admins, else current project is used
 * @param {string} org The project org - only honored for cloud admins, else current org is used
 * @return true on success or false otherwise
 */
exports.deleteProject = async (name, org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_org)) {_logUnauthorized(); return false; }
    org = roleman.getNormalizedOrg(org); name = roleman.getNormalizedProject(name);

    const id = _getProjectID(name, org);
    const commandsToUpdate = [
        {
            cmd: "delete from projects where id = ? collate nocase", 
            params: [id]
        },
        {
            cmd: "delete from projectusermappings where projectid = ? collate nocase",
            params: [id]
        }
    ];
    const deleteResult = await _db().runTransaction(commandsToUpdate);
    return deleteResult;
}

/**
 * Changes given user's role, only admins can do this.
 * @param {string} email The user's email, must be unique
 * @param {string} role The user's role, only honored for 
 *                     cloud or org admins, else the user role is used
 * @param {string} org The user's organization, only honored for 
 *                     cloud admins, else the current org is used
 * @return true on succes, false otherwise
 */
exports.changeUserRole = async function(email, role, org) {
    if ((!roleman.isCloudAdminLoggedIn()) && (!roleman.isOrgAdminLoggedIn())) {_logUnauthorized(); return false;}

    const query = "update users set role = ? where id = ? collate nocase and org = ? collate nocase", 
        orgFixed = roleman.getNormalizedOrg(org), roleFixed = roleman.getNormalizedRole(role);
    return await _db().runCmd(query, [roleFixed, email, orgFixed]);
}

/**
 * Adds the given user to the DB
 * @param {string} email The user's email, must be unique
 * @param {string} name The user's name 
 * @param {string} org The user's organization, only honored for 
 *                     cloud admins, else the current org is used.
 * @param {string} role The user's role, only honored for 
 *                     cloud or org admins, else the user role is used.
 * @return true on succes, false otherwise
 */
exports.addUserToDB = async (email, name, org=KLOUD_CONSTANTS.env.org(), role=KLOUD_CONSTANTS.ROLES.USER) => {
    if ((!await roleman.isSetupMode()) && (!roleman.checkAccess(roleman.ACTIONS.add_user_to_org))) {
        _logUnauthorized(); return false; }

    const query = "insert into users(id, name, org, role) values (?,?,?,?)", 
        orgFixed = roleman.getNormalizedOrg(org), roleFixed = roleman.getNormalizedRole(role);
    return await _db().runCmd(query, [email.toLocaleLowerCase(), name, orgFixed, roleFixed]);
}

/**
 * Removes the given user from the DB, assumption is that he is under the
 * same org as the admin removing him. Only admin can remove, anyone can add
 * as removal is a destructive operation.
 * @param {string} email The user's email
 * @param {string} org The user's organization, only honored for 
 *                     cloud admins, else the current org is used.
 * @return true on succes, false otherwise
 */
exports.removeUserFromDB = async (email, org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}

    const orgFixed = roleman.getNormalizedOrg(org), userid = email.toLocaleLowerCase();
    const userToDelete = await exports.getUserForEmail(email);
    if (roleman.isNormalUserLoggedIn() && (userToDelete.role != KLOUD_CONSTANTS.ROLES.USER)) {  // can't delete admins by users
        _logUnauthorized(); return false; }  

    const commandsToUpdate = [
        {
            cmd: "delete from users where id=? collate nocase and org=? collate nocase", 
            params: [userid, orgFixed]
        },
        {
            cmd: "delete from projectusermappings where userid=? collate nocase",
            params: [userid]
        }
    ];
    const deleteResult = await _db().runTransaction(commandsToUpdate);
    return deleteResult;
}

/**
 * Adds the given user to the currently logged in user's project
 * @param {string} userid The user ID to add 
 * @param {string} project The project to add to, only honored for org admins, 
 *                         else current project is used
 * @param {string} org The org, only honored for cloud admins.
 * @returns true on succes, false otherwise
 */
exports.addUserToProject = async (userid, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const query = "insert into projectusermappings(userid, projectid) values (?,?)"
    return await _db().runCmd(query, [userid, _getProjectID(project, org)]);
}

/**
 * Removes the given user from the project. This does not remove the 
 * user from the DB. So any current project user or admin can perform 
 * this operation.
 * @param {string} user The user ID to add 
 * @param {string} project The project to add to, only honored for org admins, 
 *                         else current project is used
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on succes, false otherwise
 */
exports.removeUserFromProject = async (user, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const query = "delete from projectusermappings where userid=? collate nocase and projectid=? collate nocase"
    return await _db().runCmd(query, [user, _getProjectID(project, org)]);
}

/**
 * Returns all currently registered admins, for an org, could be null in case of error.
 * Only cloud admin or an org admin can retrieve this list.
 * @param {string} org  The org, a case insensitive search will be performed. This param is only
 *                      honored if a cloud admin is logged in, else the org of the currently logged
 *                      in user will be used.
 */
exports.getAllAdmins = async (org=KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_org)) {_logUnauthorized(); return false;}
    org = roleman.getNormalizedOrg(org);

    const users = await _db().getQuery(
        `select * from users where org = ? collate nocase and role = ${KLOUD_CONSTANTS.ROLES.ORG_ADMIN} collate nocase`, 
        [roleman.isCloudAdminLoggedIn()?org:KLOUD_CONSTANTS.env.org()]);
    return users;
}

/**
 * Returns user account for the given email address. Any currently logged
 * in user from the org can fetch this.
 * @param {string} email Expected email address
 * @param {string} org The org, a case insensitive search will be performed. This param is only
 *            honored if a cloud admin is logged in, else the org of the currently logged
 *            in user will be used.
 * @return The account object or null on error
 */
exports.getUserForEmail = async (email, org=KLOUD_CONSTANTS.env.org()) => {
    org = roleman.getNormalizedOrg(org);

    const users = await _db().getQuery("select * from users where id = ? collate nocase and org = ? collate nocase", 
        [email.toLocaleLowerCase(), roleman.isCloudAdminLoggedIn()?org:KLOUD_CONSTANTS.env.org()]);
    if (users && users.length) return users[0]; else return null;
}

/**
 * Logs the given user in and sets up for environment variables
 * @param {string} email The email
 * @param {string} project The project the user will work on
 * @return true on success and false otherwise
 */
exports.loginUser = async (email, project=KLOUD_CONSTANTS.DEFAULT_PROJECT) => {
    const users = await _db().getQuery("select * from users where id = ? collate nocase", email.toLocaleLowerCase());
    if (!users || !users.length) return false;  // bad ID   
    return users[0];
}

/**
 * Checks that the user belongs to the given project
 * @param {string} userid The userid, if skipped is auto picked from the environment
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true if the user belongs to the given project, else false
 */
exports.checkUserBelongsToProject = async function (userid=KLOUD_CONSTANTS.env.userid(), 
        project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {

    org = roleman.getNormalizedOrg(org);

    const projectid = _getProjectID(project, org);
    const check = await _db().getQuery("select projectid from projectusermappings where userid = ? collate nocase and projectid = ? collate nocase", 
        [userid, projectid]);
    if (!check || !check.length) return false;  // user isn't part of this project
    else return true;
}

/**
 * Checks that the user belongs to any project in their org
 * @param {string} userid The userid, if skipped is auto picked from the environment
 * @returns true if the user belongs to any project, else false
 */
exports.checkUserBelongsToAnyProject = async function (userid=KLOUD_CONSTANTS.env.userid) {
    const check = await _db().getQuery("select p.* from users u join projectusermappings pum on pum.userid = u.id join projects p on p.id = pum.projectid where u.id = ? and p.org = u.org;", [userid]);
    if (!check || !check.length) return false;  // user isn't part of any project
    else return true;
}

/**
 * Adds the given object to the recycle bin table
 * @param {string} objectid The object ID
 * @param {string||object} object The object itself
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.addObjectToRecycleBin = async function(objectid, object, project=KLOUD_CONSTANTS.env.prj(), 
        org=KLOUD_CONSTANTS.env.org()) {
            
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${objectid.toString()+"_"+Date.now()+Math.random().toString().split(".")[1]}`,
        objectJSON = JSON.stringify(object);
    const query = "insert into recyclebin (id, resourceid, object, org, projectid) values (?,?,?,?,?)";
    return await _db().runCmd(query, [id, objectid, objectJSON, org, project]);
}

/**
 * Returns the given recycle bin objects.
 * @param {string} objectid The object ID
 * @param {number} idstamp The particular object ID stamp (if not passed all matching objects are returned)
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns The objects, if found, else null. Can be one or more if the same object was deleted multiple times.
 */
exports.getObjectsFromRecycleBin = async function(objectid, idstamp="", project=KLOUD_CONSTANTS.env.prj(), 
        org=KLOUD_CONSTANTS.env.org()) {
            
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);
    if (idstamp && (!idstamp.startsWith(`${org}_${project}_${objectid.toString()}`))) { // don't let users get other org or project resources
        _logUnauthorized(); return false;}

    const id = idstamp||`${org}_${project}_${objectid.toString()}`; // if exact idstamp was provided then use it
    const query = idstamp ? "select * from recyclebin where id=? collate nocase" :
        "select * from recyclebin where id like ? collate nocase";
    const results = await _db().getQuery(query, [idstamp?id:id+"%"]);
    if (results) for (const result of results) result.object = JSON.parse(result.object);
    return results;
}

/**
 * Deletes the given objects, if it exists from the recycle bin.
 * @param {string} objectid The object ID
 * @param {number} idstamp The particular object ID stamp (if not passed all matching objects are deleted)
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.deleteObjectsFromRecyclebin = async function(objectid, idstamp="", project=KLOUD_CONSTANTS.env.prj(), 
        org=KLOUD_CONSTANTS.env.org()) {

    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);
    if (idstamp && (!idstamp.startsWith(`${org}_${project}_${objectid.toString()}`))) { // don't let users delete other org or project resources
        _logUnauthorized(); return false;}

    const id = idstamp||`${org}_${project}_${objectid.toString()}`;
    const query = idstamp ? "delete from recyclebin where id=? collate nocase" : 
        "delete from recyclebin where id like ? collate nocase";
    return await _db().runCmd(query, [idstamp?id:id+"%"]);
}

/**
 * Deletes the given snapshot, if it exists in the DB.
 * @param {string} resource_id The resource ID for which this snapshot is for
 * @param {string} snapshot_id The snapshot ID
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.deleteSnapshot = async function(resource_id, snapshot_id, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${resource_id}_${snapshot_id}`;
    const commandsToRun = [
        {
            cmd: "delete from snapshots where id=? collate nocase", 
            params:  [id]
        },
        {
            cmd: "delete from relationships where pk1=? collate nocase and pk2=? collate nocase",
            params: [id, resource_id]
        }
    ];
    const transactionResult = await _db().runTransaction(commandsToRun);
    return transactionResult;
}

/**
 * Deletes all snapshots for a given resource, if they exists in the DB.
 * @param {string} resource_id The resource ID for which this snapshot is for
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.deleteAllSnapshotsForResource = async function(resource_id, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const commandsToRun = [
        {
            cmd: "delete from snapshots where id in (select pk1 from relationships where pk2=? collate nocase)", 
            params:  [resource_id]
        },
        {
            cmd: "delete from relationships where pk2 = ? and type = 'snapshot",
            params: [resource_id]
        }
    ];
    const deleteResult = await _db().runTransaction(commandsToRun);
    return deleteResult;
}

/**
 * Adds snapshot information to the database.
 * @param {string} resource_id The resource ID for which this snapshot is for
 * @param {string} snapshot_id The snapshot name or ID
 * @param {string} extrainfo Any additional information
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure 
 */
exports.addOrUpdateSnapshot = async function(resource_id, snapshot_id, extrainfo="", project=KLOUD_CONSTANTS.env.prj(), 
        org=KLOUD_CONSTANTS.env.org()) {

    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${resource_id}_${snapshot_id}`, projectid = _getProjectID(project, org);
    if (await exports.getSnapshot(snapshot_id, project, org)) { // don't allow adding same snapshot ID twice
        KLOUD_CONSTANTS.LOGERROR(`Snapshot with ID ${snapshot_id} already exists`); return false;}

    const cmd = "replace into snapshots (id, snapshotname, resourceid, extrainfo, org, projectid) values (?,?,?,?,?,?)";
    const params = [id, snapshot_id, resource_id, extrainfo, org, projectid];
    const insertResult = await _db().runCmd(cmd, params);
    return insertResult;
}

/**
 * Returns the given snapshot object.
 * @param {string} resource_id The resource ID for which this snapshot is for
 * @param {string} snapshot_id The snapshot ID
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns The snapshot object, if found, else null.
 */
exports.getSnapshot = async function(resource_id, snapshot_id, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${resource_id}_${snapshot_id}`;
    const query = "select * from snapshots where id=? collate nocase";
    const snapshots = await _db().getQuery(query, [id]);
    if (snapshots && snapshots.length) return snapshots[0]; else return null;
}

/**
 * Returns the list of snapshots for the given resource ID.
 * @param {string} resource_id The resource ID for which this snapshot is for, if * then all for current
 *                             project and org are returned
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns The list requested or null if none exist
 */
exports.listSnapshots = async function(resource_id, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);
    const projectid = _getProjectID(project, org);

    const query = resource_id== "*" ? "select * from snapshots where projectid=? and org =?" :
        "select * from snapshots where projectid=? and org =? and resourceid = ?";
    const snapshots = await _db().getQuery(query, resource_id== "*" ? [projectid, org] : [projectid, org, resource_id]);
    if (snapshots && snapshots.length) return snapshots; else return null;
}

/**
 * Adds vnet information to the database.
 * @param {string} vnet_id The vnet name or ID
 * @param {string} description Any additional description for the Vnet
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure 
 */
exports.addOrUpdateVnet = async function(vnet_id, description="", project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {

    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${vnet_id}`, projectid = _getProjectID(project, org);
    const cmd = "replace into vnets (id, name, description, org, projectid) values (?,?,?,?,?)", 
        params =  [id, vnet_id, description, org, projectid];
    const insertResult = await _db().runCmd(cmd, params);
    return insertResult;
}

/**
 * Returns the given vnet object.
 * @param {string} name The Vnet ID or name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns The vnet object, if found, else null.
 */
exports.getVnet = async function(vnet_id, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${vnet_id}`;
    const query = "select * from vnets where id=? collate nocase";
    const vnets = await _db().getQuery(query, [id]);
    if (vnets && vnets.length) return vnets[0]; else return null;
}

/**
 * Returns the given vnet name.
 * @param {string} name The Vnet ID
 * @returns The vnet name, if found, else null.
 */
exports.getVnetName = async function(vnet_id) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}

    const query = "select name from vnets where id=? collate nocase";
    const vnets = await _db().getQuery(query, [vnet_id]);
    if (vnets && vnets.length) return vnets[0]; else return null;
}
/**
 * Returns the list of Vnets for the given project and org.
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns The list requested or null if none exist
 */
exports.listVnets = async function(project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const projectid = _getProjectID(project, org)
    const query = "select * from vnets where org=? and projectid=?";
    const vnets = await _db().getQuery(query, [org, projectid]);
    if (vnets && vnets.length) return vnets; else return null;
}

/**
 * Deletes the given vnet, if it exists in the DB.
 * @param {string} vnet_id The ID or name of the Vnet
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.deleteVnet = async function(vnet_id, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${vnet_id}`;
    const query = "delete from vnets where id=? collate nocase";
    return await _db().runCmd(query, [id]);
}

/**
 * Adds the given VM to the Vnet
 * @param {string} vnet_id The Vnet name
 * @param {string} vm_name The VM name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.addOrUpdateVMToVnet = async function(vnet_id, vm_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    
    const id = `${org}_${project}_${vnet_id}`;
    const vm = exports.getVM(vm_name, project, org), vm_id = vm.id;

    const cmd = "replace into relationships (pk1, pk2, type) values (?,?,'vnetvm')", params =  [id, vm_id];
    const insertResult = await _db().runCmd(cmd, params);
    return insertResult;
}

/**
 * Removes the given VM from the given Vnet
 * @param {string} vnet_id The Vnet name
 * @param {string} vm_name The VM name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.deleteVMFromVnet = async function(vnet_id, vm_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    
    const id = `${org}_${project}_${vnet_id}`;
    const vm = exports.getVM(vm_name, project, org), vm_id = vm.id;

    const cmd = "delete from relationships pk1=? and pk2=? and type='vnetvm'", params =  [id, vm_id];
    const deleteResult = await _db().runCmd(cmd, params);
    return deleteResult;
}

/**
 * Returns the list of project resources allocated to the given Vnet
 * @param {string} vnet_id The Vnet name or ID
 * @param {string} type The relationship ID - for VMs it is 'vnetvm', for hosts it is 'vnethost'
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns The list of project resources allocated to the given Vnet
 */
exports.getResourcesForVnet = async function(vnet_id, type, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const id = `${org}_${project}_${vnet_id}`;
    const query = type?"select pk2 from relationships where pk1=? and type=?":"select pk2 from relationships where pk1=?";
    const results = await _db().getQuery(query, type?[id, type]:[id]);
    return _objectArrayToFlatArray(results, "pk2");
}

/**
 * Returns the list of Vnets allocated to the resource
 * @param {string} resource_id The Vnet name or ID
 * @param {string} type The relationship ID - for VMs it is 'vnetvm', for hosts it is 'vnethost'
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns The list of project resources allocated to the given Vnet
 */
exports.getVnetsForResource = async function(resource_id, type) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const query = "select pk1 from relationships where pk2=? and type=?";
    const results = await _db().getQuery(query, [resource_id, type]);
    return _objectArrayToFlatArray(results, "pk1");
}

/**
 * Adds Vnet resource mapping.
 * @param {string} vnet_id The Vnet ID
 * @param {string} pk2 The resource
 * @param {string} type Mapping type - for VMs it is 'vnetvm', for hosts it is 'vnethost'
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success and false on failure
 */
exports.addVnetResource = async (vnet_id, pk2, type, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => 
    exports.addOrUpdateRelationship(`${org}_${project}_${vnet_id}`, pk2, type, true);

/**
 * Deletes Vnet resource mapping.
 * @param {string} vnet_id The Vnet ID
 * @param {string} pk2 The resource
 * @param {string} type Mapping type - for VMs it is 'vnetvm', for hosts it is 'vnethost'
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success and false on failure
 */
exports.deleteVnetResource = async (vnet_id, pk2, type, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => 
    _db().runCmd("delete from relationships where pk1=? and pk2=? and type=?", [`${org}_${project}_${vnet_id}`, pk2, type]);

/**
 * Returns the rulesets for an org and project.
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns The rulesets if found, else null.
 */
exports.listFirewallRulesets = async function(project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const projectid = _getProjectID(project, org)
    const query = "select * from firewallrulesets where org=? and projectid=?";
    const rulesets = await _db().getQuery(query, [org,projectid]);
    if (rulesets && rulesets.length) return rulesets; else return null;
}

/**
 * Returns the given ruleset object.
 * @param {string} name The ruleset ID or name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns The ruleset object, if found, else null.
 */
exports.getFirewallRuleset = async function(ruleset, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    project = roleman.getNormalizedProject(project); org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${ruleset}`;
    const query = "select * from firewallrulesets where id=? collate nocase";
    const ruleset_entry = await _db().getQuery(query, [id]);
    if (ruleset_entry && ruleset_entry.length) return ruleset_entry[0]; else return null;
}

/**
 * Returns the given ruleset object.
 * @param {string} name The ruleset ID
 * @returns The ruleset object, if found, else null.
 */
exports.getFirewallRulesetById = async function(id) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    const query = "select * from firewallrulesets where id=? collate nocase";
    const ruleset_entry = await _db().getQuery(query, [id]);
    if (ruleset_entry && ruleset_entry.length) return ruleset_entry[0]; else return null;
}

/**
 * Adds or updates a firewall ruleset in DB
 *
 * @param {string} name Ruleset name
 * @param {string} rules_json JSON string of rules
 * @param {string} project Project (optional)
 * @param {string} org Org (optional)
 * @returns true on success, false on failure
 */
exports.addOrUpdateFirewallRuleset = async (name, description, rules_json, project = KLOUD_CONSTANTS.env.prj(), org = KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) { _logUnauthorized(); return false; }
    project = roleman.getNormalizedProject(project);org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${name}`, projectid = _getProjectID(project, org);
    const query = `REPLACE INTO firewallrulesets(id, name, description, rules_json, org, projectid) VALUES (?,?,?,?,?,?)`;
    return await _db().runCmd(query, [id, name, description, rules_json, org, projectid]);
};

/**
 * Deletes a firewall ruleset from DB
 *
 * @param {string} name Ruleset name
 * @param {string} project Project (optional)
 * @param {string} org Org (optional)
 * @returns true on success, false on failure
 */
exports.deleteFirewallRuleset = async (name, project = KLOUD_CONSTANTS.env.prj(), org = KLOUD_CONSTANTS.env.org()) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) { _logUnauthorized(); return false; }
    project = roleman.getNormalizedProject(project);org = roleman.getNormalizedOrg(org);

    const id = `${org}_${project}_${name}`;
    const query = `DELETE FROM firewallrulesets WHERE id = ?`;
    return await _db().runCmd(query, [id]);
};

/**
 * Adds the IP to the given Host. Which can later be allocated to VMs.
 * @param {string} ip The IP to add
 * @param {string} hostname The hostname where this IP is routed to.
 * @param {string} allocatedto Optional: The resource this IP is allocated to
 * @returns true on success, false on failure
 */
exports.addHostIP = async function(ip, hostname, allocatedto="") {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false;}
    
    const cmd = "insert into ip (ip, hostname, allocatedto) values(?,?,?)", params =  [ip, hostname, allocatedto];
    const insertResult = await _db().runCmd(cmd, params);
    return insertResult;
}

/**
 * Allocates the IP to the given resource. To unallocate, set resource_allocated_to to
 * blank or null.
 * @param {string} ip The IP to allocate or unallocated
 * @param {string} resource_allocated_to The resource to allocate to
 * @returns true on success, false on failure
 */
exports.allocateIP = async function(ip, resource_allocated_to) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const cmd = "update ip set allocatedto=? where ip=?", params =  [resource_allocated_to||"", ip];
    const updateResult = await _db().runCmd(cmd, params);
    return updateResult;
}

/**
 * Unallocates the given IP
 * @param {string} ip The IP to unallocate
 * @returns true on success, false on failure
 */
exports.unallocateIP = async ip => exports.allocateIP(ip);

/**
 * Returns the terminating hostname for the given IP
 * @param {string} ip The IP
 * @param {boolean} for_allocation If true only return if it is not allocated already
 * @returns The terminating hostname for the given IP
 */
exports.getHostForIP = async function(ip, for_allocation) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const query = for_allocation ? "select hostname from ip where ip=? and allocatedto=''" :
        "select hostname from ip where ip=?";
    const results = await _db().getQuery(query, [ip]);
    return results[0]?.hostname;
}

exports.getHostWithVnets = async function(vnet_ids) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    const query = `SELECT pk2 AS hostname, COUNT(*) AS matched_vnet_count, GROUP_CONCAT(pk1) AS matched_vnets FROM relationships WHERE type='vnethost' AND pk1 IN (${vnet_ids.map(_=>"?").join(",")}) GROUP BY pk2 ORDER BY matched_vnet_count DESC LIMIT 1;`;
    const results = await _db().getQuery(query, vnet_ids);
    return results[0];
}

/**
 * Returns an IP that can be assigned to vms
 * @returns An IP that can be assigned to vms
 */
exports.getAssignableIP = async function(hostname) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    const query = hostname ? "select ip from ip where allocatedto = '' and hostname = ? limit 1" : 
        "select ip from ip where allocatedto = '' limit 1";
    const params = hostname ? [hostname] : [];
    const results = await _db().getQuery(query, params);
    return results?.[0];
}

/** Returns every IP that is currently available for assignment. 
 * @returns Every IP that is currently available for assignment.
*/
exports.getAssignableIPs = async function() {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    return await _db().getQuery("select ip from ip where allocatedto = '' order by ip", []);
}

/** Returns the requested IP only when it is registered and unallocated. 
 * @returns requested IP only when it is registered and unallocated
*/
exports.getAssignableIPByAddress = async function(ip) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    const results = await _db().getQuery("select ip, hostname from ip where ip = ? and allocatedto = ''", [ip]);
    return results?.[0];
}

/**
 * Adds the given IP to resource Vnet
 * @param {string} resource_name The resource name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.addResourceVnetIP = async function(resource_name, vnet_name, ip, relation, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    
    const resource_id = `${org}_${project}_${resource_name}`;
    const vnet_id = `${org}_${project}_${vnet_name}`;

    const cmd = "insert into relationships (pk1, pk2, pk3, type) values (?,?,?,?)", params =  [resource_id, vnet_id, ip, relation];
    const insertResult = await _db().runCmd(cmd, params);
    return insertResult;
}

/**
 * Adds the given IP to VM Vnet
 * @param {string} vm_name The VM name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.addVMVnetIP = async (vm_name, vnet_name, ip, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.addResourceVnetIP(vm_name, vnet_name, ip, 'vmvnetip', project, org);

/**
 * Adds the given IP to router Vnet
 * @param {string} router_name The router name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.addRouterVnetIP = async (router_name, vnet_name, ip, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.addResourceVnetIP(router_name, vnet_name, ip, 'routervnetip', project, org);

/**
 * Adds the given IP to lb Vnet
 * @param {string} lb_name The lb name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.addLoadBalancerVnetIP = async (lb_name, vnet_name, ip, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.addResourceVnetIP(lb_name, vnet_name, ip, 'loadbalancervnetip', project, org);

/**
 * Removes the given IP from Resource Vnet
 * @param {string} resource_name The resource name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeResourceVnetIP = async function(resource_name, vnet_name, ip, relation, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    
    const resource_id = `${org}_${project}_${resource_name}`;
    const vnet_id = `${org}_${project}_${vnet_name}`;

    const cmd = "delete from relationships where pk1 = ? and pk2 = ? and pk3 = ? and type = ?", params =  [resource_id, vnet_id, ip, relation];
    const deleteResult = await _db().runCmd(cmd, params);
    return deleteResult;
}

/**
 * Removes the given IP from VM Vnet
 * @param {string} vm_name The VM name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeVMVnetIP = async (vm_name, vnet_name, ip, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.removeResourceVnetIP(vm_name, vnet_name, ip, 'vmvnetip', project, org);

/**
 * REmoves the given IP from Router Vnet
 * @param {string} router_name The router name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeRouterVnetIP = async (router_name, vnet_name, ip, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.removeResourceVnetIP(router_name, vnet_name, ip, 'routervnetip', project, org);

/**
 * Removes the given IP from lb Vnet
 * @param {string} lb_name The lb name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeLoadBalancerVnetIP = async (lb_name, vnet_name, ip, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.removeResourceVnetIP(lb_name, vnet_name, ip, 'loadbalancervnetip', project, org);


/**
 * Removes the given IP from VM Vnet
 * @param {string} vm_name The VM name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeVMVnetIP = async (vm_name, vnet_name, ip, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.removeResourceVnetIP(vm_name, vnet_name, ip, 'vmvnetip', project, org);

/**
 * REmoves the given IP from Router Vnet
 * @param {string} router_name The router name
 * @param {string} vnet_name The Vnet name
 * @param {string} ip IP
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeRouterVnetIP = async (router_name, vnet_name, ip, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.removeResourceVnetIP(router_name, vnet_name, ip, 'routervnetip', project, org);


/**
 * Removes all vmvnetip relationships for the given resource
 * @param {string} resource_name The resource name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeAllResourceVnetIPRelationships = async function(resource_name, relation_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    
    const resource_id = `${org}_${project}_${resource_name}`;
    const cmd = "delete from relationships where pk1 = ? and type = ?", params =  [resource_id, relation_name];
    const deleteResult = await _db().runCmd(cmd, params);
    return deleteResult;
}

/**
 * Removes all vmvnetip relationships for the given VM
 * @param {string} vm_name The VM name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeAllVMVnetIPRelationships = async (vm_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.removeAllResourceVnetIPRelationships(vm_name, 'vmvnetip', project, org)

/**
 * Removes all vmvnetip relationships for the given router
 * @param {string} router_name The router name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeAllRouterVnetIPRelationships = async (router_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.removeAllResourceVnetIPRelationships(router_name, 'routervnetip', project, org)

/**
 * Removes all loadbalancervnetip relationships for the given lb
 * @param {string} lb_name The lb name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeAllLoadBalancerVnetIPRelationships = async (lb_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => exports.removeAllResourceVnetIPRelationships(lb_name, 'loadbalancervnetip', project, org)

/**
 * Removes the given IP from VM Vnet
 * @param {string} vm_name The VM name
 * @param {string} vnet_name The Vnet name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns array of ips
 */
exports.getVMVnetIP = async function(vm_name, vnet_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const vm_id = `${org}_${project}_${vm_name}`;
    const vnet_id = `${org}_${project}_${vnet_name}`;

    const query = "select pk3 from relationships where pk1=? and pk2=? and type='vmvnetip'";
    const results = await _db().getQuery(query, [vm_id, vnet_id]);
    return _objectArrayToFlatArray(results, "pk3");
}

/**
 * Applies the given ruleset relation to the given vnet of vm
 * @param {string} vm_name The VM name
 * @param {string} vnet_name The Vnet name
 * @param {string} ruleset_name the name of the fw ruleset
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.addVMVnetFirewall = async function(vm_name, vnet_name, ruleset_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    
    const ruleset_id = `${org}_${project}_${ruleset_name}`;
    const vm_id = `${org}_${project}_${vm_name}`;
    const vnet_id = `${org}_${project}_${vnet_name}`;

    const cmd = "insert into relationships (pk1, pk2, pk3, type) values (?,?,?,?)", params =  [vm_id, vnet_id, ruleset_id, 'vmvnetfw'];
    const insertResult = await _db().runCmd(cmd, params);
    return insertResult;
}

/**
 * Remove the given ruleset relation from the given vnet of vm
 * @param {string} vm_name The VM name
 * @param {string} vnet_name The Vnet name
 * @param {string} ruleset_name the name of the fw ruleset
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns true on success or false on failure
 */
exports.removeVMVnetFirewall = async function(vm_name, vnet_name, ruleset_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    
    const ruleset_id = `${org}_${project}_${ruleset_name}`;
    const vm_id = `${org}_${project}_${vm_name}`;
    const vnet_id = `${org}_${project}_${vnet_name}`;

    const cmd = "delete from relationships where pk1 = ? and pk2 = ? and pk3 = ? and type = ?", params =  [vm_id, vnet_id, ruleset_id,'vmvnetfw'];
    const deleteResult = await _db().runCmd(cmd, params);
    return deleteResult;
}

/**
 * Returns the given fw rule applied to vm vnet
 * @param {string} vm_name The VM name
 * @param {string} vnet_name The Vnet name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns array of ips
 */
exports.getVMVnetFirewall = async function(vm_name, vnet_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const vm_id = `${org}_${project}_${vm_name}`;
    const vnet_id = `${org}_${project}_${vnet_name}`;

    const query = "select pk3 from relationships where pk1=? and pk2=? and type=?";
    const results = await _db().getQuery(query, [vm_id, vnet_id,"vmvnetfw"]);
    return _objectArrayToFlatArray(results, "pk3");
}

/**
 * Returns the fw rulesets applied to the given vm 
 * @param {string} vm_name The VM name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns array of rulesets
 */
exports.getVMFirewalls = async function(vm_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const vm_id = `${org}_${project}_${vm_name}`;
    const query = "select name from firewallrulesets where id in (select distinct pk3 from relationships where pk1 = ? and type = ?)";
    const results = await _db().getQuery(query, [vm_id,"vmvnetfw"]);
    return _objectArrayToFlatArray(results, "name");
}

/**
 * Returns the vms the vnet is related to 
 * @param {string} vnet_name The vnet name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns array of vms
 */
exports.getVMsForVnet = async function(vnet_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const vnet_id = `${org}_${project}_${vnet_name}`;
    const query = "select distinct pk2 from relationships where pk1 = ? and type = ?";
    const results = await _db().getQuery(query, [vnet_id,"vnetvm"]);
    return _objectArrayToFlatArray(results, "pk2");
}

/**
 * Returns the vnets and ip pairs that belong to the given router 
 * @param {string} router_name The router name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns array of vnets
 */
exports.getVnetIPsForRouter = async function(router_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    const router_id = `${org}_${project}_${router_name}`;
    const query = "select distinct pk2 as vnet, pk3 as ip from relationships where pk1 = ? and type = ?";
    const results = await _db().getQuery(query, [router_id,"routervnetip"]);
    return results;
}

/**
 * Returns the vnets and ip pairs that belong to the given lb 
 * @param {string} lb_name The lb name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns array of vnets
 */
exports.getVnetIPsForLoadBalancer = async function(lb_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    const lb_id = `${org}_${project}_${lb_name}`;
    const query = "select distinct pk2 as vnet, pk3 as ip from relationships where pk1 = ? and type = ?";
    const results = await _db().getQuery(query, [lb_id,"loadbalancervnetip"]);
    return results;
}

/**
 * Returns the vms the fw rulesets is applied to 
 * @param {string} ruleset_name The ruleset name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns array of vms
 */
exports.getVMsForRuleset = async function(ruleset_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const ruleset_id = `${org}_${project}_${ruleset_name}`;
    const query = "select name from vms where id in (select distinct pk1 from relationships where pk3 = ? and type = ?)";
    const results = await _db().getQuery(query, [ruleset_id,"vmvnetfw"]);
    return _objectArrayToFlatArray(results, "name");
}

/**
 * Returns the private ip addresses assigned to the given VM across all vnets
 * @param {string} vm_name The VM name
 * @param {string} project The project, if skipped is auto picked from the environment
 * @param {string} org The org, if skipped is auto picked from the environment
 * @returns array of ips
 */
exports.getVMPrivateIPs = async function(vm_name, project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_project_resource)) {_logUnauthorized(); return false;}
    
    const vm_id = `${org}_${project}_${vm_name}`;
    const query = "select pk3 from relationships where pk1 = ? and type = ?;";
    const results = await _db().getQuery(query, [vm_id,"vmvnetip"]);
    return _objectArrayToFlatArray(results, "pk3");
}

/**
 * Runs the given SQL on the DB blindly. Must be very careful. Only cloud admins can run this.
 * @param sql The SQL to run on the DB.
 * @return The results of the SQL.
 */
exports.runSQL = async function(sql) {
    if (!roleman.isCloudAdminLoggedIn()) {_logUnauthorized(); return false;}
    if (sql.toLocaleLowerCase().startsWith("select")) return await _db().getQuery(sql);
    else return await _db().runCmd(sql);
}

/**
 * Adds a reationship.
 * @param {string} pk1 Primary Key 1
 * @param {string} pk2 Primary Key 2
 * @param {string} type The type of relationship
 * @param {boolean} pk1pk2typeUniqueConstraint If true then pk1 and pk2 and type is a unique relationship
 * @returns true on success and false on failure.
 */
exports.addOrUpdateRelationship = async function(pk1, pk2, type, pk1pk2typeUniqueConstraint) {
    let cmd = "insert into relationships (type, pk1, pk2) values (?,?,?)";
    if (pk1pk2typeUniqueConstraint) {
        const checkCmd = "select * from relationships where pk1=? and pk2=?", params =  [pk1, pk2];
        const result = await _db().getQuery(checkCmd, params), relationshipExists = result && result.length;
        if (relationshipExists && (result[0].type == type)) return true;   // same relationship exists already
        if (relationshipExists) cmd = "update relationships set type=? where pk1=? and pk2=?)";
    }
    const cmdResult = await _db().runCmd(cmd, [type, pk1, pk2]);
    return cmdResult;
}

/**
 * Returns relationships
 * @param primary_key Either of the primary keys to select
 * @param type The type of relationship
 * @return The results of the SQL.
 */
exports.getRelationships = async function(primary_key, type) {
    const cmd = "select * from relationships where pk1=? or pk2=? and type=?", params =  [primary_key, primary_key, type];
    const result = await _db().runCmd(cmd, params);
    return result;
}

/**
 * Returns relationships
 * @param primary_key Either of the primary keys to select
 * @param type The type of relationship
 * @return The results of the SQL.
 */
exports.deleteRelationship = async function(primary_key, type) {
    const cmd = "delete from relationships where pk1=? or pk2=? and type=?", params =  [primary_key, primary_key, type];
    const result = await _db().runCmd(cmd, params);
    return result;
}

/**
 * Update the given user's role in DB
 * @param {string} email The user's email, must be unique
 * @param {string} role The user's role to be
 * @return true on succes, false otherwise
 */
exports.updateKDUserRole = async function(email, role) {
    if (role == KLOUD_CONSTANTS.ROLES.CLOUD_ADMIN) return false;  // other user's can't become cloudadmin
    const userToUpdate = (await _db().getQuery("select * from users where id = ?", [email]))[0];
    if (userToUpdate.role == KLOUD_CONSTANTS.ROLES.CLOUD_ADMIN) return false;  // cloudadmin can not become orgadmin or user
    const query = "update users set role = ? where id = ? collate nocase";
    return await _db().runCmd(query, [role, userToUpdate.id]);
}

/**
 * Returns the quota rules which apply to the given org and resource type. An entry for the
 * org itself wins, otherwise the entry for all orgs (*) applies.
 * @param {string} org The org
 * @param {string} resource_type The resource type, e.g. vm or ip
 * @return The quota rules object, or null if no quota applies (or on error)
 */
exports.getQuota = async (org, resource_type) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return null;}

    const query = "select quota_rules_json from quotas where resource_type = ? collate nocase and \
        (org = ? collate nocase or org = '*') order by (org = '*') asc limit 1";
    const rows = await _db().getQuery(query, [resource_type, org]);
    if ((!rows) || (!rows.length)) return null;

    try {return JSON.parse(rows[0].quota_rules_json);} catch (err) {
        KLOUD_CONSTANTS.LOGERROR(`Unable to parse the quota rules for org ${org} and resource type ${resource_type}, ignoring the quota. ${err}`);
        return null;
    }
}

/**
 * Sets (adds or replaces) the quota rules for the given org and resource type. Only cloud admins can do this.
 * @param {string} org The org, or * to apply to all orgs which do not have an explicit entry
 * @param {string} resource_type The resource type, e.g. vm or ip
 * @param {object} rules The quota rules object
 * @return true on success or false otherwise
 */
exports.setQuota = async (org, resource_type, rules) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false;}

    const query = "replace into quotas(id, org, resource_type, quota_rules_json) values (?,?,?,?)";
    return await _db().runCmd(query, [`${org.toLowerCase()}|${resource_type.toLowerCase()}`, org,
        resource_type.toLowerCase(), JSON.stringify(rules)]);
}

/**
 * Removes the quota for the given org and resource type. Only cloud admins can do this.
 * @param {string} org The org, or *
 * @param {string} resource_type The resource type, e.g. vm or ip
 * @return true on success or false otherwise
 */
exports.deleteQuota = async (org, resource_type) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {_logUnauthorized(); return false;}

    const query = "delete from quotas where org = ? collate nocase and resource_type = ? collate nocase";
    return await _db().runCmd(query, [org, resource_type]);
}

/**
 * Lists all quotas. Only cloud admins can do this.
 * @param {string} org Optional: list only the quotas for this org
 * @return Array of quota objects {org, resource_type, rules} or null on error
 */
exports.listQuotas = async org => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource)) {_logUnauthorized(); return null;}

    const rows = org ? await _db().getQuery("select * from quotas where org = ? collate nocase order by org, resource_type", [org]) :
        await _db().getQuery("select * from quotas order by org, resource_type", []);
    if (!rows) return null;

    const quotas = []; for (const row of rows) {
        let rules; try {rules = JSON.parse(row.quota_rules_json);} catch (err) {
            KLOUD_CONSTANTS.LOGERROR(`Unable to parse the quota rules for ${row.id}. ${err}`); rules = {};
        }
        quotas.push({org: row.org, resource_type: row.resource_type, rules, timestamp: row.timestamp});
    }
    return quotas;
}

/**
 * Returns the current committed usage of the given org, i.e. what exists in the VMs table.
 * IPs are counted from the IPs assigned to the org's VMs.
 * @param {string} org The org
 * @return {vms, cores, memory_mb, disk_gb, ips} or null on error
 */
exports.getOrgUsage = async org => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return null;}

    const columns = Object.entries(_QUOTA_USAGE_SQL).map(([amount, expression]) => `${expression} as ${amount}`).join(", ");
    const rows = await _db().getQuery(`select ${columns} from vms where org = ? collate nocase`, [org]);
    if ((!rows) || (!rows.length)) return null; else return rows[0];
}

/**
 * Reserves quota atomically - the reservation is inserted only if, for every given check, the org's
 * committed usage plus its active reservations plus the requested amount is within the limit.
 * This is a single SQL statement, so SQLite serializes it against all other writers, including
 * other processes using the same DB. A multi-statement transaction is not used as the DB driver
 * shares one connection across all requests of the process.
 * @param {string} id The unique reservation ID
 * @param {string} org The org
 * @param {string} resource_type The resource type, e.g. vm or ip
 * @param {object} amounts The amounts to reserve, e.g. {vms, cores, memory_mb, disk_gb}
 * @param {array} checks Array of {amount, requested, limit}, amount must be a key of the usage, e.g. cores
 * @param {string} command The command which holds the reservation
 * @param {number} expires The epoch time in milliseconds after which the reservation is ignored
 * @return true if reserved, false if a limit would be exceeded, null on error
 */
exports.reserveQuota = async (id, org, resource_type, amounts, checks, command, expires) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return null;}

    const conditions = ["1 = 1"], conditionParams = [], now = Date.now();
    for (const {amount, requested, limit} of checks) {
        if (!_QUOTA_USAGE_SQL[amount]) {KLOUD_CONSTANTS.LOGERROR(`Unknown quota amount ${amount}.`); return null;}
        conditions.push(`(select ${_QUOTA_USAGE_SQL[amount]} from vms where org = ? collate nocase) + \
            ifnull((select sum(json_extract(amounts_json, '$.${amount}')) from quota_reservations where \
            org = ? collate nocase and resource_type = ? collate nocase and expires > ?), 0) + ? <= ?`);
        conditionParams.push(org, org, resource_type, now, requested, limit);
    }

    const query = `insert into quota_reservations(id, org, resource_type, amounts_json, command, expires) \
        select ?, ?, ?, ?, ?, ? where ${conditions.join(" and ")} returning id`;
    const rows = await _db().getQuery(query, [id, org, resource_type, JSON.stringify(amounts), command, expires, ...conditionParams]);
    if (!rows) return null; else return rows.length == 1;
}

/**
 * Releases the given quota reservation.
 * @param {string} id The reservation ID
 * @return true on success or false otherwise
 */
exports.releaseQuotaReservation = async id => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    return await _db().runCmd("delete from quota_reservations where id = ?", [id]);
}

/**
 * Renews the given quota reservation, so it doesn't expire while its command is still running.
 * @param {string} id The reservation ID
 * @param {number} expires The new expiry time, epoch milliseconds
 * @return true on success or false otherwise
 */
exports.renewQuotaReservation = async (id, expires) => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    return await _db().runCmd("update quota_reservations set expires = ? where id = ?", [expires, id]);
}

/**
 * Returns the sum of all active (not expired) reservations for the given org and resource type.
 * @param {string} org The org
 * @param {string} resource_type The resource type, e.g. vm or ip
 * @return Object with the summed amounts per key (empty if no reservations) or null on error
 */
exports.sumQuotaReservations = async (org, resource_type) => {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource_for_project)) {_logUnauthorized(); return null;}

    const query = "select amounts_json from quota_reservations where org = ? collate nocase and \
        resource_type = ? collate nocase and expires > ?";
    const rows = await _db().getQuery(query, [org, resource_type, Date.now()]);
    if (!rows) return null;

    const sums = {}; for (const row of rows) {
        let amounts; try {amounts = JSON.parse(row.amounts_json);} catch (err) {
            KLOUD_CONSTANTS.LOGERROR(`Unable to parse a quota reservation for org ${org}, skipping it. ${err}`); continue;
        }
        for (const [key, value] of Object.entries(amounts)) sums[key] = (sums[key]||0) + value;
    }
    return sums;
}

/**
 * Deletes all expired quota reservations, i.e. the ones left behind by commands which died.
 * @return true on success or false otherwise
 */
exports.purgeExpiredQuotaReservations = async _ => {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_project_resource)) {_logUnauthorized(); return false;}
    return await _db().runCmd("delete from quota_reservations where expires <= ?", [Date.now()]);
}

/** Org usage per quota amount, as SQL aggregate expressions over the vms table. Keys are trusted, never user input. */
const _QUOTA_USAGE_SQL = Object.freeze({
    vms: "count(*)",
    cores: "ifnull(sum(cpus), 0)",
    memory_mb: "ifnull(sum(memory), 0) / 1048576.0",
    disk_gb: "ifnull(sum(disk), 0) / 1073741824.0",
    ips: "ifnull(sum(case when trim(ips) != '' then length(ips) - length(replace(ips, ',', '')) + 1 else 0 end), 0)"
});

const _logUnauthorized = _ => KLOUD_CONSTANTS.LOGERROR("User is not authorized.");

const _getProjectID = (project=KLOUD_CONSTANTS.env.prj(), org=KLOUD_CONSTANTS.env.org()) => 
    `${roleman.getNormalizedProject(project)}_${roleman.getNormalizedOrg(org)}`;

function _objectArrayToFlatArray(arrayOfObjects, key) {
    const results = []; for (const objectThis of (arrayOfObjects||[])) if (objectThis[key]) results.push(objectThis[key]);
    return results;
}

async function _initMonkshuGlobalAndGetDBModuleAsync() {
    const monkshuDBWrapped = await monkshubridge.initMonkshuGlobalAndGetModuleAsync("db");
    const dbDriverMonkshu = await monkshuDBWrapped.getDBDriver("sqlite", KLOUDUST_MAIN_DBFILE, dbschema);
    const monkshuDBDriverWrapped = kdutils.wrapObjectInNewContext(dbDriverMonkshu, {CONSTANTS, LOG});
    const db = monkshuDBDriverWrapped; await db.init(); 
    await _addHostCPUModelColumnIfMissing(db); await _addQuotaTablesIfMissing(db); await _addSharedStorageTablesIfMissing(db); return db;
}

/** Existing databases predate the quota tables, create them once if missing. Keep in sync with kd_dbschema.jsonx */
async function _addQuotaTablesIfMissing(db) {
    await db.runCmd("CREATE TABLE IF NOT EXISTS quotas(id varchar not null primary key, org varchar not null, \
        resource_type varchar not null, quota_rules_json varchar not null, \
        timestamp integer default (cast(strftime('%s','now') || substr(strftime('%f','now'),4) as integer)))", []);
    await db.runCmd("CREATE TABLE IF NOT EXISTS quota_reservations(id varchar not null primary key, org varchar not null, \
        resource_type varchar not null, amounts_json varchar not null, command varchar, expires integer not null, \
        timestamp integer default (cast(strftime('%s','now') || substr(strftime('%f','now'),4) as integer)))", []);
}

/** Existing databases predate shared storage and the schema only runs on new ones, add its tables once if missing */
async function _addSharedStorageTablesIfMissing(db) {
    for (const table of ["sharedstorage", "hoststorage"]) {
        const tableSQL = dbschema.find(sql => sql.trim().startsWith(`CREATE TABLE ${table}(`));
        await db.runCmd(tableSQL.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS"), []);
    }
}

/** Existing databases predate the hosts.cpumodel column, add it once if missing */
async function _addHostCPUModelColumnIfMissing(db) {
    const columns = await db.getQuery("PRAGMA table_info(hosts)", []);
    for (const column of columns) if (column.name == "cpumodel") return;
    await db.runCmd("ALTER TABLE hosts ADD COLUMN cpumodel varchar default ''", []);
}

const _db = _ => KLOUD_CONSTANTS.env.db;
