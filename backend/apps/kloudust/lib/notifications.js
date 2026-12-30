/**
 * Command completion email notifications.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const mailer = require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/mailer.js`);

const RESOURCE_COMMANDS = new Set([
    "addHost", "addImage", "addProject", "addSharedStorage", "addVMDisk", "addVMVnet", "addAutomation",
    "applyFirewallRuleset", "assignIPToVM", "assignVnetIP", "changeUserRole", "cloneVM", "createFirewallRuleset",
    "createOrUpdateLoadBalancer", "createOrUpdateRouter", "createVM", "createVnet", "deleteAutomation",
    "deleteFirewallRuleset", "deleteHost", "deleteImage", "deleteLoadBalancer", "deleteProject", "deleteRouter",
    "deleteSnapshot", "deleteUser", "deleteUserFromProject", "deleteVM", "deleteVMVnet", "deleteVnet",
    "deleteVnetFromHost", "liveMigrate", "migrateHostLayout", "powerOpVM", "rebootHost", "removeFirewallRuleset",
    "removeUserFromProject", "removeVMDisk", "resizeVM", "restoreSnapshot", "setOrgQuota", "snapshot"
]);

exports.sendCommandCompletionNotifications = async (command, commandParams, result) => {
    if (!CMD_CONSTANTS.NOTIFIABLE_COMMANDS.includes(command)) return;  // only send email-notifications for NOTIFIABLE_COMMANDS
    const org = KLOUD_CONSTANTS.env.org(), project = KLOUD_CONSTANTS.env.prj();
    const notifications = await dbAbstractor.getNotificationsForCommand(org, project, command);
    const resource = _getResource(command, commandParams);
    const status = result.result ? "completed successfully" : "failed";
    for (const notification of notifications) {
        const recipients = await dbAbstractor.getNotificationRecipients(notification, org, project);
        const subject = `Kloudust command ${command} ${result.result ? "completed" : "failed"}`;
        const text = `Command: ${command}\nStatus: ${status}\nOrganization: ${org}\nProject: ${project}\nResource: ${resource}`;
        const html = `<p><strong>Command:</strong> ${_escape(command)}<br>`+
            `<strong>Status:</strong> ${_escape(status)}<br>`+
            `<strong>Organization:</strong> ${_escape(org)}<br>`+
            `<strong>Project:</strong> ${_escape(project)}<br>`+
            `<strong>Resource:</strong> ${_escape(resource)}</p>`;
        await Promise.all(recipients.map(recipient => mailer.email(recipient.id, subject, html, text)));
    }
}

function _getResource(command, params) {
    const name = RESOURCE_COMMANDS.has(command) ? params?.[0] : "";
    const resourceName = name == null ? "" : String(name).trim();
    return resourceName ? `${command}: ${resourceName}` : command;
}

function _escape(value) {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;");
}
