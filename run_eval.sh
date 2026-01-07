#!/usr/bin/env bash
set -euo pipefail

REPEATS="${REPEATS:-1}"
MAX_STEPS="${MAX_STEPS:-25}"
HEADLESS="${HEADLESS:-false}"

export MAX_STEPS
export HEADLESS

echo "Running Mind2Web..."
node benchmarkRunner.js \
  --tasks ./tasks/Mind2Web_subset.json \
  --output ./runs/Mind2Web \
  --repeats "$REPEATS"

echo "Running WebVoyager..."
node benchmarkRunner.js \
  --tasks ./tasks/webvoyager_subset.json \
  --output ./runs/webvoyager \
  --repeats "$REPEATS"

echo "Running WebTailBench..."
node benchmarkRunner.js \
  --tasks ./tasks/webtailbench_subset.json \
  --output ./runs/webtailbench \
  --repeats "$REPEATS"

echo "Running Deepshop..."
node benchmarkRunner.js \
  --tasks ./tasks/deepshop_subset.json \
  --output ./runs/deepshop \
  --repeats "$REPEATS"

echo "Done."
