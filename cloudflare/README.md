# Adaptive subscription website

The Cloudflare service is maintained and released separately at
[allexxex/adaptive-subscription](https://github.com/allexxex/adaptive-subscription).
That repository contains the multi-account website, deployment configuration,
tests and migration instructions for existing publishers.

The desktop publisher remains in this repository. See
[rule publishing](../docs/RULE-PUBLISHING.md) for connecting it to the website.

The original single-account Worker source remains available in historical
tags through `v0.1.0-rc.3-rules.2`. When upgrading an existing deployment,
follow the service's migration instructions to retain stored rules and URLs.
