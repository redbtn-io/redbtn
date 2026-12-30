// Run with mongosh against the archive database before deploying get_recent_runs.
// The graph and stream indexes cannot serve a caller-wide sort. The tool hints
// this key pattern so a missing index cannot turn into a collection scan.
db.runEvents.createIndex({ userId: 1, startedAt: -1 });
