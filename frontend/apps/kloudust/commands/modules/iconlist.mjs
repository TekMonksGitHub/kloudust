/**
 * Returns HTML for icon lists to be displayed
 * in a main area.
 * 
 * (C) 2023 TekMonks. All rights reserved.
 * License: See enclosed license.txt file.
 */

const HTML_TEMPLATE = `
<style>
div#body {
    overflow: hidden;
    max-height: 100%;
    box-sizing: border-box;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    font-family: var(--kd-font-sans);
    color: var(--kd-ink);
    background-color: transparent;
}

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

div#buttons {
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: flex-start;
    flex-wrap: wrap;
    gap: var(--kd-space-4);
    width: 100%;
    margin-top: 0;
    padding: var(--kd-space-1) var(--kd-space-8) var(--kd-space-8);   /* top room so the hover lift is not clipped by overflow-y */
    box-sizing: border-box;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--kd-line-strong) transparent;
}
div#button {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--kd-space-3);
    width: 160px;
    height: auto;
    margin: 0;
    padding: var(--kd-space-5) var(--kd-space-3) var(--kd-space-4);
    box-sizing: border-box;
    overflow: hidden;
    background-color: var(--kd-surface);
    border: 1px solid var(--kd-line);
    border-radius: var(--kd-radius-md);
    color: var(--kd-ink);
    font-size: var(--kd-text-sm);
    font-weight: 600;
    cursor: pointer;
    transition: border-color var(--kd-dur-fast) var(--kd-ease-out), transform var(--kd-dur-fast) var(--kd-ease-out);
}
div#button:hover {border-color: var(--kd-line-strong); transform: translateY(-2px);}
div#button:active {transform: scale(0.98);}
div#button img {width: 48px; height: 48px; object-fit: contain; filter: var(--kd-icon-filter);}
div#button span {text-align: center;}
</style>
{{#style}}<style>{{{.}}}</style>{{/style}}

<div id="body">
<div id="close" onclick='event.stopPropagation(); monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager.closeForm(this)'>X</div>

<div id="buttons">
{{#icons}}
<div id="button" onclick="window.monkshu_env.apps[APP_CONSTANTS.APP_NAME].iconlist.cmdClicked('{{id}}')">
    <img src="{{{logo}}}"><span>{{label}}</span>
</div>
{{/icons}}
</div>

</div>
`;

async function getHTML(formObject, cmdmanager) {
    const cmdlist = (await import(`${APP_CONSTANTS.LIB_PATH}/cmdlist.mjs`)).cmdlist;

    // plug ourselves into the enviornment if not present
    if (!monkshu_env.apps[APP_CONSTANTS.APP_NAME].iconlist) monkshu_env.apps[APP_CONSTANTS.APP_NAME].iconlist = iconlist;
    const commands = await cmdlist.getCommands(undefined, formObject); 
    for (const command of commands) cmdmanager.registerCommand(command);

    const html = await $$.librouter.expandPageData(HTML_TEMPLATE, undefined, {icons: commands, style: formObject.style});
    return html;
}

export const iconlist = {getHTML, cmdClicked: id => monkshu_env.apps[APP_CONSTANTS.APP_NAME].cmdmanager.cmdClicked(id)};