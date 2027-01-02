/**
 * Helper utilities for cognition graph nodes
 */

/**
 * Get ordinal suffix for node number (1st, 2nd, 3rd, 4th, etc.)
 */
function getOrdinalSuffix(num: number): string {
  const j = num % 10;
  const k = num % 100;
  
  if (j === 1 && k !== 11) return 'st';
  if (j === 2 && k !== 12) return 'nd';
  if (j === 3 && k !== 13) return 'rd';
  return 'th';
}

// Only replace named slots once. Names, messages and tool output are data, never templates.
export function fillSlots(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (slot, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : slot);
}

export function initialSystemMessage(template?: string, source?: { device?: string; application?: string }): string {
  if (typeof template !== 'string' || !template) return '';
  return fillSlots(template, {
    date: new Date().toLocaleDateString(),
    device: source?.device || 'unknown',
    application: source?.application || 'unknown',
  });
}

/** The date changes daily. The legacy ordinal can still change on each visit to a node. */
export function getNodeSystemPrefix(nodeNumber: number, nodeName: string, template?: string): string {
  if (typeof template !== 'string' || !template) return '';
  const now = new Date();

  // Format: "Saturday, November 9, 2025" — day precision on purpose (above).
  const dateStr = now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const ordinal = `${nodeNumber}${getOrdinalSuffix(nodeNumber)}`;

  return fillSlots(template, { nodeName, ordinal, date: dateStr });
}

/**
 * Track node execution count across retries
 * Each node should maintain its own counter and increment on retries
 */
export class NodeCounter {
  private count: number;
  
  constructor(initialCount: number = 1) {
    this.count = initialCount;
  }
  
  get current(): number {
    return this.count;
  }
  
  increment(): number {
    return ++this.count;
  }
  
  reset(): void {
    this.count = 1;
  }
}
