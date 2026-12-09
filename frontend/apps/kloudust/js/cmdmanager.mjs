/**
 * Handles Kloudust UI commands. Registers and runs them.
 *  
 * (C) 2022 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

import {rolemanager as roleman} from "./rolemanager.mjs";
import {blackboard} from "/framework/js/blackboard.mjs";

const REGISTERED_COMMANDS = {}, KLOUDUST_CMDLINE = "kloudust_cmdline", AUTOMATION_CMDLINE = "automation_cmdline", 
    FRONTEND_MODULE = "frontend_module", ALERT_OBJECT_KEY = "__com_tekmonks_kloudust_frontend_alerts", 
    ALERT_ERROR = "error", ALERT_INFO = "info", RAW_COMMANDLINE_COMMAND = "RAW_COMMANDLINE", 
    TABLE_DISPLAY = "table_display", apiman = $$.libapimanager;

const cmd_stack = [];
const COMPONENT_RENDERED_TOPIC = "__org_monkshu_component_rendered", pendingComponentRenders = new Map();
let formOpening = false;

blackboard.registerListener(COMPONENT_RENDERED_TOPIC, componentNameAndID => {
    const waiters = pendingComponentRenders.get(componentNameAndID);
    if (waiters) {
        pendingComponentRenders.delete(componentNameAndID);
        for (const resolve of waiters) resolve();
    }
});

/**
 * Registers the given command object.
 * @param {Object} cmdObject Command object
 */
function registerCommand(cmdObject) {
    REGISTERED_COMMANDS[cmdObject.id] = cmdObject;

    // plug ourselves into the enviornment if not present
    if (!monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager) monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager = cmdmanager;
}

/**
 * Handles command clicked event
 * @param {string} id The ID of the command clicked 
 * @returns The command output
 */
async function cmdClicked(id) {
    if (formOpening) return;
    const command = REGISTERED_COMMANDS[id]; if (!command) {LOG.error(`Commands ${id} not found.`); return;}

    const main = monkshu_env.apps[APP_CONSTANTS.APP_NAME].main;
    let loadingShown = false, renderWait;
    formOpening = true;
    try {
        loadingShown = main.showFormLoading();
        const formJSON = await $$.requireJSON(`${APP_CONSTANTS.FORMS_PATH}/${id}.form.json`, APP_CONSTANTS.INSECURE_DEVELOPMENT_MODE?true:undefined);
        const html = await _getFormHTML(formJSON);
        const formType = formJSON.type.toLowerCase();
        const componentName = formType == KLOUDUST_CMDLINE || formType == AUTOMATION_CMDLINE ? "form-runner" :
            formType == TABLE_DISPLAY ? "table-list" : null;
        if (componentName) renderWait = _waitForComponentRendered(`${componentName}#${formJSON.id}`);
        main.showContent(html, true);
        if (!cmd_stack.length) cmd_stack.push(id); else if (cmd_stack[cmd_stack.length-1] != id) cmd_stack.push(id);
        if (renderWait) await renderWait.promise;
        else await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    } catch (err) {LOG.error(`Error loading command files for ${id}: ${err}`); return;}
    finally {
        if(renderWait) renderWait.cancel();
        if (loadingShown) main.hideFormLoading();
        formOpening = false;
    }
}

function _waitForComponentRendered(componentNameAndID) {
    let resolve;
    const promise = new Promise(done => {resolve = done;});
    const waiters = pendingComponentRenders.get(componentNameAndID)||[];
    waiters.push(resolve);
    pendingComponentRenders.set(componentNameAndID, waiters);

    return {
        promise,
        cancel: () => {
            const currentWaiters = pendingComponentRenders.get(componentNameAndID);
            if (!currentWaiters) return;
            const index = currentWaiters.indexOf(resolve);
            if (index >= 0) currentWaiters.splice(index, 1);
            if (!currentWaiters.length) pendingComponentRenders.delete(componentNameAndID);
        }
    };
}

function closeForm() {
    const _currentForm = cmd_stack.pop(), nextForm = cmd_stack.pop();
    if (nextForm) cmdClicked(nextForm); else monkshu_env.apps[APP_CONSTANTS.APP_NAME].main.hideOpenContent(); 
}

function reloadForm() {
    const currentForm = cmd_stack.pop()
    cmdClicked(currentForm);
}

async function formSubmitted(id, values) {
    closeForm();    // close the form

    const form = await $$.requireJSON(`${APP_CONSTANTS.FORMS_PATH}/${id}.form.json`); 

    if (form.type == AUTOMATION_CMDLINE) {
        const automationModule = (await import(`${APP_CONSTANTS.AUTOMATIONS_PATH}/${form.command}.mjs`))[form.command];
        const valueArray = []; for (const key of form.kloudust_cmdline_params) valueArray.push(values[key]);
        await automationModule.exec(valueArray, async (command, project)=>kdcmd(RAW_COMMANDLINE_COMMAND, ["command"], {command}, project));
    } else if (form.type == KLOUDUST_CMDLINE) await kdcmd(form.command, form.kloudust_cmdline_params, values);
}

function addAlert(id, text, isError) {
    const formattedAlert = {type: isError?ALERT_ERROR:ALERT_INFO, message: text};
    const alertObject = $$.libsession.get(ALERT_OBJECT_KEY, {});
    const thisAlertStack = alertObject[id]||[];
    thisAlertStack.push(formattedAlert);
    alertObject[id] = thisAlertStack;
    $$.libsession.set(ALERT_OBJECT_KEY, alertObject);
    try {blackboard.broadcastMessage("kd-alert", {id, alert: formattedAlert});} catch (err) {LOG.error(`Alert listener failed: ${err}`);}
}

function getAlerts() {
    const alertObject = $$.libsession.get(ALERT_OBJECT_KEY, {});
    return $$.libutil.clone(alertObject);
}

const clearAlerts = _ => $$.libsession.set(ALERT_OBJECT_KEY, {});

async function kdcmd(formCommand, formKloudust_cmdline_params, values, projectOverride, disableAlertsAndSSE) {
    if (values._override_form_command) formCommand = values._override_form_command;
    let command = formCommand == RAW_COMMANDLINE_COMMAND?"":formCommand;
    const cmdLineMap = formKloudust_cmdline_params;
    for (const param of cmdLineMap) command += formCommand == RAW_COMMANDLINE_COMMAND ?
        values[param]+" " : " "+('"'+values[param]+'"'||'""');
    command = command.trim();
    
    const project = projectOverride || $$.libsession.get(APP_CONSTANTS.ACTIVE_PROJECT, APP_CONSTANTS.DEFAULT_PROJECT);
    const alertID = Date.now();
    if (!disableAlertsAndSSE) _processCommandOutput(alertID, `Running command for project ${project} - ${command}`, false);
    const clientid = `${$$.libsession.get(APP_CONSTANTS.USERID)}_${$$.libsession.get(APP_CONSTANTS.USERORG)}`;
    const cmdResult = await apiman.rest({url: APP_CONSTANTS.API_KLOUDUSTCMD, type: "POST", 
        req: {cmd: command, project, clientid}, sendToken: true, sseURL: disableAlertsAndSSE? null : {url: APP_CONSTANTS.API_SSE, params: {clientid}}});
    if (!disableAlertsAndSSE) { if (cmdResult?.result) {
            _processCommandOutput(alertID, `Success. Command output follows.`);
            if ((cmdResult.out||"").trim() != "") _processCommandOutput(alertID, cmdResult.out); 
            if ((cmdResult.err||"").trim() != "") _processCommandOutput(alertID, cmdResult.err); 
            _processCommandOutput(alertID, `Exit code: ${cmdResult.exitcode}`);
        } else _processCommandOutput(alertID, `Command Failed for project ${project} - ${command}${cmdResult?.err?". Error was\n"+cmdResult.err:""}`, true);
    } return cmdResult;
}

function _processCommandOutput(id, text, isError=false) {
    if (isError) addAlert(id, text, true);
    else addAlert(id, text);
}

async function _getFormHTML(formJSON) {
    let html = "";

    if (formJSON.type.toLowerCase() == KLOUDUST_CMDLINE || formJSON.type.toLowerCase() == AUTOMATION_CMDLINE) {
        const base64FormJSON = $$.libutil.stringToBase64(JSON.stringify(formJSON.form)), id = formJSON.id;
        if (formJSON.i18n) for (const [lang, i18nObject] of Object.entries(formJSON.i18n)) await $$.libi18n.setI18NObject(lang, i18nObject);

        html = `<form-runner id="${id}" data-form='${base64FormJSON}'
            onclose='monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager.closeForm()'
            onsubmit='monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager.formSubmitted("${id}", formdata)'></form-runner>`;
    }

    if (formJSON.type.toLowerCase() == TABLE_DISPLAY) {
        const base64TabledefJSON = $$.libutil.stringToBase64(JSON.stringify(formJSON.tabledef)), id = formJSON.id;
        if (formJSON.i18n) for (const [lang, i18nObject] of Object.entries(formJSON.i18n)) await $$.libi18n.setI18NObject(lang, i18nObject);

        html = `<table-list id="${id}" data-tabledef='${base64TabledefJSON}'
            onclose='monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager.closeForm()'></table-list>`;
    }
    
    if (formJSON.type.toLowerCase() == FRONTEND_MODULE) {
        const formModule = await import(`${APP_CONSTANTS.FORM_MODULES_PATH}/${formJSON.command}.mjs`);
        html = await formModule[formJSON.command].getHTML(formJSON, cmdmanager);
    }

    return html;
}

export const cmdmanager = {registerCommand, cmdClicked, formSubmitted, closeForm, addAlert, getAlerts, clearAlerts,
    reloadForm, isCloudAdminLoggedIn: roleman.isCloudAdminLoggedIn, ALERT_ERROR, ALERT_INFO, kdcmd};