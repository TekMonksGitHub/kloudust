/**
 * Command completion email notifications.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const mailer = require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/mailer.js`);

exports.sendCommandCompletionNotifications = async (command, result) => {
    if (!CMD_CONSTANTS.NOTIFIABLE_COMMANDS.includes(command)) return;  // only send email-notifications for NOTIFIABLE_COMMANDS
    const org = KLOUD_CONSTANTS.env.org(), project = KLOUD_CONSTANTS.env.prj();
    const notifications = await dbAbstractor.getNotificationsForCommand(org, project, command);
    const status = result.result ? "completed successfully" : "failed";
    const metadata = result.result ? result.metadata : null;  
    const metadataText = metadata ? `\nMetadata: ${metadata}` : "";
    const metadataHtml = metadata ? `<br><strong>Metadata:</strong> ${_escape(metadata)}` : "";
    for (const notification of notifications) {
        const recipients = await dbAbstractor.getNotificationRecipients(notification, org, project);
        const subject = `Kloudust command ${command} ${result.result ? "completed" : "failed"}`;
        const text = `Command: ${command}\nStatus: ${status}\nOrganization: ${org}\nProject: ${project}${metadataText}`;
        const html = `<p><strong>Command:</strong> ${_escape(command)}<br>`+
            `<strong>Status:</strong> ${_escape(status)}<br>`+
            `<strong>Organization:</strong> ${_escape(org)}<br>`+
            `<strong>Project:</strong> ${_escape(project)}${metadataHtml}</p>`;
        await Promise.all(recipients.map(recipient => mailer.email(recipient.id, subject, html, text)));
    }
}

const _escape = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;");
