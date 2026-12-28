/**
 * Command completion email notifications.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const mailer = require(`${KLOUD_CONSTANTS.MONKSHU_BACKEND_LIBDIR}/mailer.js`);

exports.sendCommandCompletionNotifications = async (command, result) => {
    const notifications = await dbAbstractor.getNotificationsForCommand(KLOUD_CONSTANTS.env.org(), command);
    for (const notification of notifications) {
        const recipients = await dbAbstractor.getNotificationRecipients(notification);
        const subject = `Kloudust command ${command} ${result.result ? "completed" : "failed"}`;
        const text = `The Kloudust command ${command} ${result.result ? "completed successfully" : "failed"}.\n\n${result.out||result.err||""}`;
        const html = `<p>The Kloudust command <strong>${_escape(command)}</strong> ${result.result ? "completed successfully" : "failed"}.</p>`+
            (result.out||result.err ? `<pre>${_escape(result.out||result.err)}</pre>` : "");
        await Promise.all(recipients.map(recipient => mailer.email(recipient.id, subject, html, text)));
    }
}

function _escape(value) {
    return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;");
}
