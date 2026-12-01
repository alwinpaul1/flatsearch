#!/usr/bin/env node
import { DatabaseSync } from "node:sqlite";

const statement = process.argv[process.argv.indexOf("--command") + 1];
const db = new DatabaseSync(process.env.FAKE_D1_FILE);
const reads = /^\s*SELECT/i.test(statement) || /RETURNING/i.test(statement);
const results = reads ? db.prepare(statement).all() : (db.exec(statement), []);
console.log(JSON.stringify([{ results, success: true }]));
