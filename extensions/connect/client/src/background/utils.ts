export function activateTab(tabId: number): Promise<boolean> {
    return new Promise((resolve) => {
        chrome.tabs.update(tabId, { active: true }, () => {
            const success = !chrome.runtime.lastError;
            resolve(success);
        });
    });
}

export function openTab(url: string): Promise<chrome.tabs.Tab> {
    return new Promise((resolve) => {
        chrome.tabs.query({ url }, async ([tab]) => {
            if (tab?.id) {
                await activateTab(tab.id);
                resolve(tab);
            } else {
                chrome.tabs.create({ url, active: true }, (tab) => {
                    resolve(tab);
                });
            }
        });
    });
}

export { toBase64, fromBase64, utf8Bytes, randomBytes, randomBase64 } from '@keewebx/connect-sdk/legacy';
