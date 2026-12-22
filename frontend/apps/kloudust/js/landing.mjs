/**
 * Landing page behaviour: section navigation, sign in, the header's scrolled
 * state and reveal-on-scroll motion. Motion is skipped when the user prefers
 * reduced motion or the browser lacks IntersectionObserver, and content is
 * never hidden unless motion is enabled here.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed license.txt file.
 */

const LOGIN_BACKGROUND = "#2b2d2f";	// Tekmonks Login takes one background colour and has no theme option
const MOTION_CLASS = "kd-motion", SHOWN_CLASS = "shown", SCROLLED_CLASS = "scrolled",
	REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** Sets up the page. Called once per page load from landing.html. */
function init() {
	_watchHeader();
	_revealOnScroll();
}

/** Starts sign in by sending the user straight to Tekmonks Login */
async function signIn() {
	const {tkmlogin} = await import(APP_CONSTANTS.TKMLOGIN_LIB);
	const loginAPIKey = $$.libapimanager.getAPIKeyFor(APP_CONSTANTS.API_LOGIN);
	tkmlogin.login(await $$.libi18n.get("Title"), $$.librouter.encodeURL(APP_CONSTANTS.LOGINRESULT_HTML),
		`${APP_CONSTANTS.API_LOGIN}?op=getotk&x-api-key=${loginAPIKey}`, LOGIN_BACKGROUND, APP_CONSTANTS.TKMLOGINAPP_URL);
}

/**
 * Scrolls to a section of the page. Uses scrollIntoView rather than #hash links,
 * as the router owns the page URL.
 * @param {string} id The section's element ID
 */
function scrollToSection(id) {
	const section = document.getElementById(id); if (!section) return;
	const reduced = window.matchMedia?.(REDUCED_MOTION_QUERY).matches;
	section.scrollIntoView({behavior: reduced ? "auto" : "smooth", block: "start"});
}

/** Adds the "scrolled" class to the top bar once the page has moved, so it can gain its border */
function _watchHeader() {
	const header = document.querySelector("header#topbar"); if (!header) return;
	const update = _ => header.classList.toggle(SCROLLED_CLASS, window.scrollY > 8);
	update(); window.addEventListener("scroll", update, {passive: true});
}

/** Fades each .reveal element in when it scrolls into view. Skipped for reduced motion or old browsers. */
function _revealOnScroll() {
	const reduced = window.matchMedia?.(REDUCED_MOTION_QUERY).matches;
	if (reduced || !("IntersectionObserver" in window)) return;	// content stays visible as authored

	const elements = document.querySelectorAll(".reveal");
	const observer = new IntersectionObserver(entries => {
		for (const entry of entries) if (entry.isIntersecting) {
			entry.target.classList.add(SHOWN_CLASS); observer.unobserve(entry.target);
		}
	}, {rootMargin: "0px 0px -8% 0px", threshold: 0.08});

	document.documentElement.classList.add(MOTION_CLASS);
	for (const [index, element] of elements.entries()) {
		element.style.transitionDelay = `${Math.min(index, 4) * 60}ms`;	// light stagger for the hero
		observer.observe(element);
	}
}

export const landing = {init, signIn, scrollToSection};
