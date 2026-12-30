/**
 * Constants for Kloudust commands.
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

exports.FALSE_RESULT = (err="", out="") => {return {result: false, err, out}};
exports.TRUE_RESULT = (out="", err="") => {return {result: true, err, out}};
exports.RESULT_WITH_METADATA = (result, metadata) => (result && result.result) ? {...result, metadata} : result;
exports.SCRIPT_JSONOUT_SPLITTER = "-----KLOUDUST_JSON_OUT-----";
exports.PROJECT_EXCLUDED_COMMANDS = ["getUserProjects", "addHost", "rebootHost", "addImage", "addUser", 
    "lookupHost", "listHosts", "listHostResources", "listVMsForHost", "customCmd", "changeUserRole", 
    "liveMigrate", "listVMImages", "initOrg", "listAutomations", "getOptionalFeatures", "setOrgQuota", "listOrgQuotas",
    "report", "migrateHostLayout", "listNotifications", "editNotifications"];
exports.NOTIFIABLE_COMMANDS = ["addAutomation", "addHost", "addHostIP", "addHostStorage", "addImage", "addProject", 
    "addSharedStorage", "addUser", "addUserToProject", "addVMDisk", "addVMVnet", "applyFirewallRuleset", "assignHostIP", 
    "assignIPToVM", "assignVnetIP", "changeUserRole", "cloneVM", "createFirewallRuleset", "createOrUpdateLoadBalancer", 
    "createOrUpdateRouter", "createVM", "createVnet", "deleteAutomation", "deleteFirewallRuleset", "deleteHost", "deleteImage", 
    "deleteLoadBalancer", "deleteProject", "deleteRouter", "deleteSnapshot", "deleteUser", "deleteUserFromProject", "deleteVM", 
    "deleteVMVnet", "deleteVnet", "deleteVnetFromHost", "liveMigrate", "migrateHostLayout", "powerOpVM", "rebootHost", 
    "removeFirewallRuleset", "removeUserFromProject", "removeVMDisk", "resizeVM", "restoreSnapshot", "setOrgQuota", "snapshot", 
    "unassignHostIP", "unassignIPToVM", "unassignVnetIP"];
exports.VM_POWER_STATES = Object.freeze({BOOTING: "booting", RUNNING: "running", STOPPED: "stopped", UNKNOWN: "unknown"});
