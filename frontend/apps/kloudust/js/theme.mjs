/**
 * Light and dark theme handling.
 *
 * The user's choice is kept in localStorage so it survives sign out and new
 * sessions. With no saved choice the operating system setting is followed.
 * The resolved theme is rendered into each page as <html data-kd-theme="...">
 * via the KD_THEME page data, so pages paint in the right theme from the start;
 * css/theme.css keys the dark tokens off that attribute.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed license.txt file.
 */

const THEME_STORAGE_KEY = "__org_kloudust_theme", THEME_ATTRIBUTE = "data-kd-theme",
	DARK = "dark", LIGHT = "light", DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";
let systemListenerAdded = false;

/** @returns {string|null} The saved theme, or null if the user has not chosen one */
function getSaved() {
	try {
		const saved = localStorage.getItem(THEME_STORAGE_KEY);
		return saved == DARK || saved == LIGHT ? saved : null;
	} catch (err) {return null;}	// storage can be blocked by browser privacy settings
}

/** @returns {string} The theme in effect, "light" or "dark" */
const get = _ => getSaved() || (window.matchMedia?.(DARK_MEDIA_QUERY).matches ? DARK : LIGHT);

/** Applies the given theme, or the one in effect, to the current page */
const apply = (theme=get()) => document.documentElement.setAttribute(THEME_ATTRIBUTE, theme);

/** Switches between light and dark, starting from what the page shows, and saves the choice */
function toggle() {
	const shown = document.documentElement.getAttribute(THEME_ATTRIBUTE) || get();
	const next = shown == DARK ? LIGHT : DARK;
	try {localStorage.setItem(THEME_STORAGE_KEY, next);}
	catch (err) {LOG.warn(`Theme choice could not be saved, it will apply to this page only. Error: ${err}`);}
	apply(next);
}

/** Adds the resolved theme to every page's data, and follows OS changes while no choice is saved */
function interceptPageLoadData() {
	$$.librouter.addOnLoadPageData("*", async data => data.KD_THEME = get());

	if (!systemListenerAdded) {	// window outlives page loads, so register once
		window.matchMedia?.(DARK_MEDIA_QUERY).addEventListener?.("change", _ => {if (!getSaved()) apply();});
		systemListenerAdded = true;
	}
}

export const theme = {get, apply, toggle, interceptPageLoadData};
