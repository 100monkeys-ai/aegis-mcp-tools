#!/usr/bin/env ruby
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright 2026 100monkeys.ai
#
# The Cloudflare API token deploys the Zaru MCP server's Worker to the
# account. It is held only by the steps that need it, and nothing a
# dependency's install script or a restored cache wrote runs beside it
# (zaru ITEM-1932, the precedent of zaru ITEM-1908):
#
# - no job of .github/workflows/deploy.yml carries CLOUDFLARE_API_TOKEN in its
#   job-level env (every step, `npm ci` among them, would read it);
# - a step that carries the token runs only the token check or
#   `npx --no-install wrangler deploy`;
# - in a job that carries it, every `npm ci` / `npm install` passes
#   `--ignore-scripts`, setup-node restores no npm cache, and checkout keeps
#   no credentials (`persist-credentials: false`).
#
# Exits 1 with one line per breach.
require "yaml"

path = ARGV[0] || ".github/workflows/deploy.yml"
workflow = YAML.safe_load(File.read(path), aliases: true)
token = "secrets.CLOUDFLARE_API_TOKEN"
breaches = []

carries = ->(env) { env.is_a?(Hash) && env.values.any? { |v| v.to_s.include?(token) } }

(workflow["jobs"] || {}).each do |name, job|
  steps = job["steps"] || []
  job_holds = carries.(job["env"])
  step_holds = steps.any? { |s| carries.(s["env"]) }
  next unless job_holds || step_holds

  breaches << "#{name}: CLOUDFLARE_API_TOKEN is in the job's env, so every step reads it" if job_holds

  steps.each_with_index do |step, i|
    label = step["name"] || step["uses"] || step["run"].to_s.lines.first.to_s.strip
    run = step["run"].to_s
    if carries.(step["env"])
      token_check = run.include?("CLOUDFLARE_API_TOKEN") && !run.include?("wrangler")
      deploy = run.strip.match?(/\Anpx --no-install wrangler deploy\b/)
      unless token_check || deploy
        breaches << "#{name} step #{i} (#{label}): holds the token but is neither the token check nor `npx --no-install wrangler deploy`"
      end
    end
    run.scan(/npm (?:ci|install|i)\b[^\n]*/).each do |cmd|
      unless cmd.include?("--ignore-scripts")
        breaches << "#{name} step #{i} (#{label}): `#{cmd.strip}` runs install scripts in the token's job"
      end
    end
    uses = step["uses"].to_s
    with = step["with"] || {}
    if uses.start_with?("actions/setup-node") && with.key?("cache")
      breaches << "#{name} step #{i} (#{label}): restores an npm cache in the token's job"
    end
    if uses.start_with?("actions/checkout") && with["persist-credentials"] != false
      breaches << "#{name} step #{i} (#{label}): checkout keeps the job token in .git/config"
    end
  end
end

if breaches.empty?
  puts "#{path}: the Cloudflare token is held only by the token check and wrangler deploy"
else
  breaches.each { |b| puts "::error::#{b}" }
  exit 1
end
