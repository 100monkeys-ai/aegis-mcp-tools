#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2026 100monkeys.ai
#
# A deploy started by CI deploys only main's head: an older commit never
# overwrites a newer one. Deploys start when each commit's CI completes, and
# CI runs finish in any order, so an older commit's deploy can reach the
# deploy-main concurrency group after a newer one has deployed. That run is
# skipped with a notice; the head's own run deploys the head. A deploy
# dispatched by hand (EVENT=workflow_dispatch) is a deliberate choice of
# commit, a rollback included, and is not gated.
#
# In:  EVENT, SOURCE_SHA (the commit this run deploys), HEAD_SHA (main's
#      head, read inside the concurrency group).
# Out: deploy=true|false in $GITHUB_OUTPUT. An unknown or malformed sha is
#      an error, never a deploy.
set -euo pipefail

if [[ "${EVENT:-}" == workflow_dispatch ]]; then
    echo "deploy=true" >>"$GITHUB_OUTPUT"
    echo "dispatched by hand: the commit chosen is deployed"
    exit 0
fi

sha_re='^[0-9a-f]{40}$'
if [[ ! "${SOURCE_SHA:-}" =~ $sha_re ]]; then
    echo "::error::SOURCE_SHA '${SOURCE_SHA:-}' is not a commit sha; nothing deployed"
    exit 1
fi
if [[ ! "${HEAD_SHA:-}" =~ $sha_re ]]; then
    echo "::error::main's head could not be read ('${HEAD_SHA:-}'); ${SOURCE_SHA} not deployed"
    exit 1
fi

if [[ "$SOURCE_SHA" == "$HEAD_SHA" ]]; then
    echo "deploy=true" >>"$GITHUB_OUTPUT"
    echo "${SOURCE_SHA} is main's head: deploying"
else
    echo "deploy=false" >>"$GITHUB_OUTPUT"
    echo "::notice title=Deploy skipped::${SOURCE_SHA} is no longer main's head (${HEAD_SHA}); the head's own run deploys it, so this older commit is not deployed over it"
fi
