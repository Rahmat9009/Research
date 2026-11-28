# Evaluation labels

`labels.csv` holds the expected outcome for each sample brief, written by hand before the agent was run on them.

Only the evaluation script may read this folder. Agent code must never read it, the same way the agent never reads the Trap Pack's `EXPECTED.md`.
