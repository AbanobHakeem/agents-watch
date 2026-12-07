#!/usr/bin/env node
// A source checkout runs the TypeScript as it is; an installed package has only the built copy,
// because Node will not read TypeScript from inside node_modules.
import { existsSync } from 'node:fs';

const source = new URL('../src/cli.ts', import.meta.url);
await import(existsSync(source) ? source.href : new URL('../dist/cli.js', import.meta.url).href);
