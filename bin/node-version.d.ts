// Types of node-version.js, which stays JavaScript so that an old Node can run it

/** Whether `version` ("26.3.1", also with a v) is below the lowest one of `range` (">=26.4") */
export function tooOld(version: string, range: string): boolean;
/** Stops with a message on a Node older than package.json's engines asks for */
export function checkNode(): void;
