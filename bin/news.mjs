#!/usr/bin/env node
import { main } from "./tech-digest.mjs";

await main(process.argv.slice(2), { legacy: true });
