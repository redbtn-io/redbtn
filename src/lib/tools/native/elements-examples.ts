/**
 * A finished example for each kind: ops an agent can send as they are, then change the words and numbers.
 * Naming a kind's shape was not enough. Agents guessed the row fields and settings and had edits refused.
 */
type Json = Record<string, unknown>;

const tasks = [{ task: 'Book the hotel', done: true }, { task: 'Pack chargers', done: false }];
const plan = [
  { day: 'Saturday', time: '09:00', event: 'Breakfast', place: 'Market hall' },
  { day: 'Saturday', time: '11:00', event: 'Museum', place: 'Old town' },
];
const costs = [{ item: 'Hotel', amount: 220 }, { item: 'Food', amount: 90 }];
const readings = { shape: 'series', value: [4, 7, 5], labels: ['2026-01-05', '2026-01-06', '2026-01-07'] };
const named = [{ name: 'Lisbon' }, { name: 'Porto' }, { name: 'Faro' }];
const places = [{ name: 'Market hall', lat: 38.707, lng: -9.146 }, { name: 'Castle', lat: 38.714, lng: -9.133 }];
const steps = { nodes: ['Draft', 'Review', 'Send'], edges: [[0, 1], [1, 2]] };
const folders = [{ name: 'Trip', children: ['Tickets', 'Maps'] }];

const literals: Record<string, Json> = {
  value: { shape: 'value', value: 42, unit: 'kg' },
  badge: { shape: 'value', value: 'Open' },
  meter: { shape: 'value', value: 73, unit: '%' },
  slider: { shape: 'value', value: 40 },
  counter: { shape: 'value', value: 3 },
  toggle: { shape: 'value', value: true },
  heading: { shape: 'text', value: 'Weekend in Lisbon' },
  note: { shape: 'text', value: 'Bring a jacket for the evening.' },
  input: { shape: 'text', value: '' },
  detail: { shape: 'record', value: { hotel: 'Casa Azul', nights: 2 } },
  card: { shape: 'record', value: { hotel: 'Casa Azul', nights: 2 } },
  json: { shape: 'record', value: { hotel: 'Casa Azul', nights: 2 } },
  form: { shape: 'record', value: { name: '', guests: 2 } },
  table: { shape: 'rows', value: plan },
  list: { shape: 'rows', value: named },
  chips: { shape: 'rows', value: named },
  choice: { shape: 'rows', value: named },
  poll: { shape: 'rows', value: named },
  checklist: { shape: 'rows', value: tasks },
  board: { shape: 'rows', value: [{ task: 'Menu', status: 'Doing' }, { task: 'Music', status: 'To do' }] },
  schedule: { shape: 'rows', value: plan },
  timeline: { shape: 'rows', value: plan },
  bars: { shape: 'rows', value: costs, unit: '€' },
  compare: { shape: 'rows', value: costs, unit: '€' },
  curve: readings,
  line: readings,
  area: readings,
  scatter: readings,
  heatmap: readings,
  tree: { shape: 'tree', value: folders },
  picker: { shape: 'tree', value: folders },
  map: { shape: 'place', value: places },
  route: { shape: 'place', value: places },
  network: { shape: 'graph', value: steps },
  flow: { shape: 'graph', value: steps },
  compose: { shape: 'rows', value: costs },
};

// Editable amounts for each source row with a total that follows them, the shape most calculators and planners need.
const budget = {
  parts: [
    { part: 'value', value: ['concat', '€', ['fixed', ['sum', ['get', 'row.amount']], 0]] },
    { part: 'repeat', children: [
      { part: 'number', key: 'row.amount', label: ['field', 'item'], unit: '€', value: ['field', 'amount'], min: 0, step: 5 },
    ] },
  ],
};

/** Kinds that only show a live screen, file, recording or feed have none: those need a source from elements_find. */
export function worked(kind: string): Json | undefined {
  const literal = Object.prototype.hasOwnProperty.call(literals, kind) && literals[kind];
  if (!literal) return;
  const doc = { v: 1, kind, title: 'Title', data: { ref: 'mine' }, ...(kind === 'compose' && { settings: budget }) };
  return {
    ops: [{ op: 'source', as: 'mine', literal }, { op: 'put', as: 'card', doc }],
    note: 'Sends as it is: change the title and content. Several Elements fit in one call. For live data leave out the source op and put its id from elements_find in data.ref.',
  };
}
