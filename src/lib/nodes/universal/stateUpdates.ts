/** Graph outputs can name fields, but cannot traverse shared prototypes. */
export function safeOutputKey(key: string): boolean {
    return key !== '__proto__' && key !== 'prototype' && key !== 'constructor';
}

export function convertFlatToNested(flat: Record<string, any>): Record<string, any> {
    const nested: Record<string, any> = {};
    for (const [path, value] of Object.entries(flat)) {
        const parts = path.split('.');
        if (!parts.every(safeOutputKey)) continue;
        let current = nested;
        for (const part of parts.slice(0, -1)) {
            if (!Object.prototype.hasOwnProperty.call(current, part)) current[part] = {};
            current = current[part];
        }
        current[parts[parts.length - 1]] = value;
    }
    return nested;
}
