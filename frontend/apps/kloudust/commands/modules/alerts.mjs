/**
 * Returns HTML for the cloud alerts
 * 
 * (C) 2023 TekMonks. All rights reserved.
 * License: See enclosed license.txt file.
 */

import {blackboard} from "/framework/js/blackboard.mjs";
const RESOURCES_PATH = $$.libutil.getModulePath(import.meta)+"/resources";

const STACK_TOGGLE = `
        const containerThis = this.nextElementSibling;
        containerThis.classList.toggle('visible');
        if (containerThis.classList.contains('visible')) this.innerText = this.innerText.replace('>','⌄');
        else this.innerText = this.innerText.replace('⌄','>');
    `;

const HTML_TEMPLATE = `
<style>
body {height: 100%; margin: 0;}

div#body {
    overflow: hidden;
    max-height: 100vh;
    box-sizing: border-box;
    height: 100vh;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    font-family: var(--kd-font-sans);
    color: var(--kd-ink-2);
    background-color: transparent;
}

span#header {
    display: flex;
    flex-direction: row;
}
div#clear {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 32px;
    height: 32px;
    padding: 0 var(--kd-space-3);
    margin: var(--kd-space-3) 0;
    box-sizing: border-box;
    border: 1px solid var(--kd-line-strong);
    border-radius: var(--kd-radius-sm);
    background-color: var(--kd-surface);
    color: var(--kd-ink);
    cursor: pointer;
    transition: background-color var(--kd-dur-fast) var(--kd-ease-out), border-color var(--kd-dur-fast) var(--kd-ease-out);
}
div#clear:hover {background-color: var(--kd-surface-hover); border-color: var(--kd-ink-3);}
div#clear img {width: 16px; height: 16px; object-fit: contain; filter: var(--kd-white-icon-filter);}
div#close {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    padding: 0;
    margin: var(--kd-space-3) var(--kd-space-4);
    box-sizing: border-box;
    border-radius: var(--kd-radius-sm);
    background-color: transparent;
    color: var(--kd-ink-2);
    font-size: 0;
    cursor: pointer;
    transition: background-color var(--kd-dur-fast) var(--kd-ease-out), color var(--kd-dur-fast) var(--kd-ease-out);
}
div#close::after {content: "\\2715"; font-size: var(--kd-text-lg); line-height: 1;}
div#close:hover {background-color: var(--kd-surface-hover); color: var(--kd-ink);}
div#close:active {transform: scale(0.96);}

div#main {
    display: flex;
    flex-direction: column;
    width: 100%;
    box-sizing: border-box;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
}

span#alertpartition {
    display: inline-block;
    flex-shrink: 0;
    max-width: calc(100% - 2 * var(--kd-space-6));
    margin: var(--kd-space-2) var(--kd-space-6) var(--kd-space-1);
    padding: var(--kd-space-1) 0;
    box-sizing: border-box;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    cursor: pointer;
    font-size: var(--kd-text-sm);
    font-weight: 600;
    color: var(--kd-ink-2);
}
span#alertpartition:hover {color: var(--kd-ink);}
div#alertcontainer {
    height: 0;
    flex-shrink: 0;
    margin: 0 var(--kd-space-6) var(--kd-space-2);
    border: 1px solid var(--kd-line-strong);
    border-radius: var(--kd-radius-md);
    background-color: var(--kd-surface);
    overflow: hidden;
}
div#alertcontainer.visible {height: auto;}
div#alertdiv {
    display: flex;
    flex-direction: row;
    align-items: center;
    padding: var(--kd-space-2) var(--kd-space-3);
    box-sizing: border-box;
    background-color: transparent;
}
div#main > div#alertdiv[data-kd-noalerts] {
    margin: 0 var(--kd-space-6);
    border: 1px solid var(--kd-line-strong);
    border-radius: var(--kd-radius-md);
    background-color: var(--kd-surface);
}
div#main div#alertdiv + div#alertdiv {border-top: 1px solid var(--kd-line);}
span#alertmessage {
    width: calc(100% - 2.5em);
    font-family: var(--kd-font-mono);
    font-size: var(--kd-text-sm);
    line-height: 1.5;
    color: var(--kd-ink);
    user-select: text;
    overflow-x: auto;
    white-space: pre-wrap;
    word-wrap: break-word;
}
span#alerticon {
    display: flex;
    align-items: center;
    width: 20px;
    height: 20px;
    margin-right: var(--kd-space-3);
    flex-shrink: 0;
}
span#alerticon img {height: 100%;}
</style>

<div id="body">
<span id="header">
<div id="clear" onclick='event.stopPropagation(); 
    monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager.clearAlerts(this);
    monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager.reloadForm(this)'><img src='{{{clear_icon}}}'></div>
<div id="close" onclick='event.stopPropagation(); monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager.closeForm(this)'>X</div>
</span>

<div id="main" data-kd-alerts>
{{^alert_stacks}}
<div id="alertdiv" data-kd-noalerts><span id="alerticon"><img src="{{{info_icon}}}"></span><span id="alertmessage">No alerts.</span></div>
{{/alert_stacks}}
{{#alert_stacks}}
    <span id="alertpartition" onclick="${STACK_TOGGLE}">&gt;&nbsp;{{{heading}}}</span>
    <div id="alertcontainer" data-alertid="{{{id}}}">
    {{#alerts}}
    <div id="alertdiv"><span id="alerticon"><img src="{{{alerticon}}}"></span><span id="alertmessage">{{{message}}}</span></div>
    {{/alerts}}
    </div>
{{/alert_stacks}}
</div>

</div>
`;

async function getHTML(_formJSON, cmdmanager) {
    const alertsObject = cmdmanager.getAlerts();
    const alertIDsSorted = Object.keys(alertsObject).sort((a, b) => a - b);
    let alertStackObjects; for (const alertID of alertIDsSorted) {
        const alertStackObject = {id: alertID, heading: $$.libutil.encodeHTMLEntities(alertsObject[alertID][0].message), alerts: []};
        for (const alert of alertsObject[alertID]) {
            if (alert.type == cmdmanager.ALERT_ERROR) alert.error = true;
            alert.alerticon = alert.error?`${RESOURCES_PATH}/alerts_error.svg`:`${RESOURCES_PATH}/alerts_info.svg`;
            alert.message = $$.libutil.encodeHTMLEntities(alert.message).replaceAll(/\r?\n/g, "<br/>");
            alertStackObject.alerts.push(alert);
        }
        if (!alertStackObjects) alertStackObjects = []; alertStackObjects.push(alertStackObject);
    }
    const html = await $$.librouter.expandPageData(HTML_TEMPLATE, undefined, {alert_stacks: alertStackObjects, 
        clear_icon: `${RESOURCES_PATH}/alerts_clear.svg`, info_icon: `${RESOURCES_PATH}/alerts_info.svg`});
    return html;
}

const _alertRowHTML = alert => `<div id="alertdiv"><span id="alerticon"><img src="${RESOURCES_PATH}/alerts_${alert.type == "error"?"error":"info"}.svg"></span><span id="alertmessage">${$$.libutil.encodeHTMLEntities(alert.message).replaceAll(/\r?\n/g, "<br/>")}</span></div>`;

blackboard.registerListener("kd-alert", ({id, alert}) => {
    const main = document.querySelector("#maincontent [data-kd-alerts]"); if (!main) return;
    main.querySelector("[data-kd-noalerts]")?.remove();
    const container = main.querySelector(`[data-alertid="${id}"]`);
    if (container) container.insertAdjacentHTML("beforeend", _alertRowHTML(alert));
    else main.insertAdjacentHTML("beforeend", `<span id="alertpartition" onclick="${STACK_TOGGLE}">&gt;&nbsp;${$$.libutil.encodeHTMLEntities(alert.message)}</span><div id="alertcontainer" data-alertid="${id}">${_alertRowHTML(alert)}</div>`);
});

export const alerts = {getHTML};