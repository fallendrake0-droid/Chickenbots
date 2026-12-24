'use strict';

/**
 * Round 56: the website is generated from the backend command registry.
 *
 * These tests exercise the real registry, the real manifest endpoint and the
 * real browser schema module (loaded from its source, so no build step can hide
 * a drift). They are the regression net for the ten operator-surface rules:
 *   1. every command is represented exactly once, with unique aliases
 *   2. public commands carry complete UI metadata and reach a real page
 *   3. argument/option schemas are internally consistent
 *   4. categories and revisions are deterministic and track the contract
 *   5. availability is live fact, separate from registration
 *   6. internal commands are explicitly marked
 *   7. every public command is reachable from the website
 *   8. generated defaults/validation never fabricate a runnable script
 *   9. the client preview matches the canonical server serialiser
 *  10. stale interfaces are refused and async jobs report honestly
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');

const { createCommandHandler } = require('../src/commands');
const { buildManifest, availabilityFor, registryRevision } = require('../src/commands/manifest');
const { createRuntime } = require('../src/runtime');
const { createDashboard, SHELL_ROUTES } = require('../src/dashboard/server');

const FRONTEND = path.resolve(__dirname, '..', 'src', 'dashboard', 'public', 'js');

function handler() {
  return createCommandHandler({});
}

function facts(patch = {}) {
  return { bots: 5, onlineBots: 5, readyBots: 5, worldLoaded: 5, checkedAt: new Date().toISOString(), ...patch };
}

function manifestOf(commands = handler().list(), factPatch = {}) {
  return buildManifest({ commands, facts: facts(factPatch) });
}

async function loadSchema() {
  const source = fs.readFileSync(path.join(FRONTEND, 'commandSchema.js'), 'utf8');
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

function request(port, requestPath, { method = 'GET', body = null, headers = {} } = {}) {
  const payload = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: requestPath, method,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers }
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch (_) { parsed = { raw: text }; }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('1. the manifest represents every registered command once, with unique aliases', () => {
  const commands = handler().list();
  const manifest = manifestOf(commands);
  assert.equal(manifest.commands.length, commands.length);
  assert.equal(manifest.totals.commands, commands.length);
  const names = manifest.commands.map((command) => command.name);
  assert.equal(new Set(names).size, names.length, 'duplicate command in manifest');
  assert.deepEqual(names.slice().sort(), commands.map((command) => command.name).sort());
  for (const alias of Object.keys(manifest.aliases)) {
    assert.ok(manifest.aliases[alias], `alias ${alias} must resolve`);
    assert.ok(names.includes(manifest.aliases[alias]), `alias ${alias} points at an unknown command`);
  }
  const aliasList = manifest.commands.flatMap((command) => command.aliases);
  assert.equal(new Set(aliasList).size, aliasList.length, 'an alias is advertised twice');
});

test('2. every public command has complete UI metadata and a real page', () => {
  const manifest = manifestOf();
  for (const command of manifest.commands) {
    assert.ok(['public', 'internal'].includes(command.uiVisibility), `${command.name}: visibility`);
    assert.equal(typeof command.uiIcon, 'string', `${command.name}: uiIcon`);
    assert.equal(typeof command.uiGroup, 'string', `${command.name}: uiGroup`);
    assert.equal(typeof command.uiOrder, 'number', `${command.name}: uiOrder`);
    assert.equal(typeof command.version, 'number', `${command.name}: version`);
    assert.equal(typeof command.outputType, 'string', `${command.name}: outputType`);
    assert.ok(Array.isArray(command.capabilities) && command.capabilities.length, `${command.name}: capabilities`);
    assert.ok(command.availability && typeof command.availability.available === 'boolean', `${command.name}: availability`);
    assert.equal(typeof command.supportsFleet, 'boolean', `${command.name}: supportsFleet`);
    assert.equal(typeof command.supportsSingleBot, 'boolean', `${command.name}: supportsSingleBot`);
    assert.equal(typeof command.requiresReadyBot, 'boolean', `${command.name}: requiresReadyBot`);
    assert.equal(typeof command.requiresWorld, 'boolean', `${command.name}: requiresWorld`);
    assert.ok(Array.isArray(command.availableModes), `${command.name}: availableModes`);
    assert.ok(Array.isArray(command.targetTypes), `${command.name}: targetTypes`);
    if (command.uiVisibility === 'public') {
      assert.ok(command.page, `${command.name}: a public command must name a page owner`);
      assert.ok(SHELL_ROUTES.has(command.page), `${command.name}: page ${command.page} is not a served shell route`);
      assert.equal(command.palette, true, `${command.name}: public commands are palette-reachable`);
    }
  }
});

test('3. argument and option schemas are consistent and never contradict the grammar', () => {
  const manifest = manifestOf();
  for (const command of manifest.commands) {
    const args = command.arguments;
    assert.deepEqual(command.argumentSchema, args, `${command.name}: argumentSchema must alias arguments`);
    assert.deepEqual(command.requiredArgs, args.filter((arg) => arg.required).map((arg) => arg.name));
    assert.deepEqual(command.optionalArgs, args.filter((arg) => !arg.required).map((arg) => arg.name));
    args.forEach((arg, index) => assert.equal(arg.position, index, `${command.name}: argument positions must be array order`));
    for (const option of command.options) {
      assert.ok(String(option.flag).startsWith('--'), `${command.name}/${option.name}: option flag`);
      assert.ok(String(option.flag).endsWith('='), `${command.name}/${option.name}: option flag must take a value`);
      if (option.values) assert.ok(option.values.length > 0, `${command.name}/${option.name}: empty enum`);
      if (option.type === 'integer') assert.ok(Number.isInteger(option.min) && Number.isInteger(option.max), `${command.name}/${option.name}: numeric bounds`);
    }
    if (command.availableModes.length) {
      for (const mode of command.availableModes) assert.equal(typeof mode, 'string', `${command.name}: mode type`);
    }
    const subNames = command.subcommands.map((entry) => (typeof entry === 'string' ? entry : entry.name));
    assert.equal(new Set(subNames).size, subNames.length, `${command.name}: duplicate subcommand`);
  }
});

test('4. the revision is deterministic and changes when the contract changes', () => {
  const commands = handler().list();
  const first = registryRevision(commands);
  const second = registryRevision(handler().list());
  assert.equal(first, second, 'an unchanged registry must keep its revision');
  const mutated = handler().list();
  const mine = mutated.find((command) => command.name === 'mine');
  mine.argumentSchema = [...mine.argumentSchema, { name: 'depth', type: 'integer', required: false, position: 99 }];
  assert.notEqual(registryRevision(mutated), first, 'a grammar change must change the revision');
  const categories = manifestOf(commands).categories;
  assert.equal(new Set(categories.map((category) => category.id)).size, categories.length, 'duplicate category');
  const grouped = categories.flatMap((category) => category.commands);
  assert.equal(grouped.length, commands.length);
  assert.equal(new Set(grouped).size, grouped.length, 'a command is grouped twice');
});

test('5. availability is live fact and registration is permanent', () => {
  const unavailable = manifestOf(handler().list(), { onlineBots: 0, readyBots: 0, worldLoaded: 0 });
  const status = unavailable.commands.find((command) => command.name === 'status');
  assert.equal(status.availability.available, true, 'a core inspection command needs no bot');
  const goto = unavailable.commands.find((command) => command.name === 'goto');
  assert.equal(goto.availability.available, false);
  assert.equal(goto.availability.code, 'NO_BOT_ONLINE');
  assert.ok(goto.availability.reason.includes('No bot'), 'the reason must be human-readable');
  assert.ok(goto.arguments.length, 'an unavailable command keeps its full schema');

  const notReady = manifestOf(handler().list(), { onlineBots: 3, readyBots: 0, worldLoaded: 0 });
  assert.equal(notReady.commands.find((command) => command.name === 'goto').availability.code, 'NO_READY_BOT');

  const noWorld = manifestOf(handler().list(), { onlineBots: 3, readyBots: 3, worldLoaded: 0 });
  assert.equal(noWorld.commands.find((command) => command.name === 'goto').availability.code, 'WORLD_NOT_LOADED');
  assert.equal(noWorld.commands.find((command) => command.name === 'status').availability.available, true);

  const ready = manifestOf();
  assert.equal(ready.commands.find((command) => command.name === 'goto').availability.available, true);
  assert.ok(ready.commands.every((command) => command.availability.available));
  assert.equal(availabilityFor({ scope: 'bot', requirements: { readyBot: true } }, null).code, 'UNKNOWN',
    'missing facts must not be reported as available');
});

test('6. internal commands are explicitly marked and excluded from public surfaces', () => {
  const manifest = manifestOf();
  const help = manifest.commands.find((command) => command.name === 'help');
  assert.equal(help.uiVisibility, 'internal');
  assert.equal(help.palette, false);
  assert.equal(manifest.totals.internalCommands, 1);
  assert.equal(manifest.totals.publicCommands, manifest.commands.length - 1);
});

test('7. every public command is reachable from search, its page and the palette', async () => {
  const schema = await loadSchema();
  const manifest = manifestOf();
  for (const command of manifest.commands.filter((entry) => entry.uiVisibility === 'public')) {
    const hits = schema.searchCommands(manifest.commands, command.name);
    assert.equal(hits[0].name, command.name, `${command.name}: name search must rank it first`);
    for (const alias of command.aliases) {
      const aliasHits = schema.searchCommands(manifest.commands, alias);
      assert.ok(aliasHits.some((entry) => entry.name === command.name), `${command.name}: alias ${alias} must find it`);
    }
    const pageCommands = schema.commandsForPage(manifest.commands, command.page).map((entry) => entry.name);
    assert.ok(pageCommands.includes(command.name), `${command.name}: missing from page ${command.page}`);
    assert.equal(command.palette, true);
    assert.ok(command.usage && command.summary, `${command.name}: documentation must exist`);
    assert.ok(command.examples !== undefined && Array.isArray(command.examples));
  }
  const internalHits = schema.searchCommands(manifest.commands, 'help');
  assert.equal(internalHits.some((command) => command.name === 'help'), false, 'internal commands are opt-in in search');
  assert.equal(schema.searchCommands(manifest.commands, 'help', { includeInternal: true })[0].name, 'help');
});

test('8. generated fields, defaults and validation match the authored schema', async () => {
  const schema = await loadSchema();
  const commands = handler().list();
  const manifest = manifestOf(commands);
  for (const command of manifest.commands) {
    const fields = schema.buildFields(command).fields;
    const base = command.arguments;
    assert.deepEqual(fields.filter((field) => !field.option).map((field) => field.name), base.map((arg) => arg.name),
      `${command.name}: field order must match the registry grammar`);
    assert.equal(fields.filter((field) => field.option).length, command.options.length,
      `${command.name}: every option needs a field`);
    const values = schema.defaultValues(command, fields, { bot: 'alpha' });
    const errors = schema.validateFields(fields, values);
    for (const error of errors) {
      const field = fields.find((entry) => entry.name === error.field);
      assert.ok(field, `${command.name}: error on unknown field`);
      assert.ok(field.required, `${command.name}/${error.field}: only required fields may be empty by default`);
    }
    for (const field of fields) {
      const value = values[field.name];
      if (value === '' || value === undefined || value === false) continue;
      assert.ok(field.required || field.kind === 'select' || field.kind === 'subcommand',
        `${command.name}/${field.name}: an optional free-text field must not be pre-filled`);
    }
  }
  const goto = manifest.commands.find((command) => command.name === 'goto');
  const gotoFields = schema.buildFields(goto).fields;
  const tooFar = schema.validateFields(gotoFields, { x: '1', y: '2', z: '3', tolerance: '9' });
  assert.ok(tooFar.some((error) => error.field === 'tolerance'), 'out-of-range tolerance must fail inline');
  const nonNumeric = schema.validateFields(gotoFields, { x: 'one', y: '2', z: '3' });
  assert.ok(nonNumeric.some((error) => error.field === 'x'));
  assert.ok(schema.validateFields(gotoFields, { x: '1', y: '2', z: '3', mode: 'warp' })
    .some((error) => error.field === 'mode'), 'an invented mode must fail');
  const required = schema.validateFields(gotoFields, {});
  assert.ok(required.filter((error) => ['x', 'y', 'z'].includes(error.field)).length === 3,
    'coordinates stay required for the leader shape');
});

test('9. the browser preview is byte-identical to the registry serialiser', async () => {
  const schema = await loadSchema();
  const commands = handler();
  const manifest = buildManifest({ commands: commands.list(), facts: facts() });
  const cases = [
    ['goto', [{ x: '100', y: '65', z: '-40' }]],
    ['goto', [{ bot: '10101000', x: '100', y: '65', z: '-40', mode: 'fast', tolerance: '2' }]],
    ['path', [{ x: '10', y: '65', z: '10', tolerance: '1' }]],
    ['mine', [{ selector: 'all', target: 'diamond' }]],
    ['team', [{ action: 'formation', formation: 'WEDGE' }]],
    ['players', [{ action: 'add', name: 'Steve', bot: 'all' }]],
    ['storage', [{ action: 'status' }]],
    ['status', [{}]]
  ];
  for (const [name, patches] of cases) {
    const command = manifest.commands.find((entry) => entry.name === name);
    assert.ok(command, `${name} must be in the manifest`);
    const fields = schema.buildFields(command).fields;
    const values = { ...schema.defaultValues(command, fields, { bot: 'alpha' }), ...patches[0] };
    for (const key of Object.keys(values)) {
      if (values[key] === undefined) delete values[key];
    }
    const filtered = {};
    for (const field of fields) if (values[field.name] !== undefined && values[field.name] !== '') filtered[field.name] = values[field.name];
    const errors = schema.validateFields(fields.filter((field) => filtered[field.name] !== undefined), filtered);
    assert.deepEqual(errors, [], `${name}: representative input must validate`);
    const args = schema.assembleArgs(fields, filtered);
    const line = schema.previewLine(command, args);
    assert.equal(line, commands.serialize(name, args), `${name}: client preview drifted from the canonical serialiser`);
  }
  const injection = [{ x: '1;sh', y: '2', z: '3' }];
  const goto = manifest.commands.find((command) => command.name === 'goto');
  const fields = schema.buildFields(goto).fields;
  const values = { ...schema.defaultValues(goto, fields), ...injection[0] };
  assert.ok(schema.validateFields(fields, values).some((error) => error.field === 'x'), 'shell syntax must fail inline');
  assert.throws(() => schema.quoteToken('x;sh'), /Illegal characters/);
});

test('10. stale interfaces are refused, previews are canonical and jobs report honestly', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  const dash = createDashboard(runtime.services, { port: 0, host: '127.0.0.1' });
  try {
    const started = await dash.start();
    const port = started.port;
    const manifestResponse = await request(port, '/api/commands/manifest');
    assert.equal(manifestResponse.status, 200);
    assert.equal(manifestResponse.body.ok, true);
    const manifest = manifestResponse.body.manifest;
    assert.equal(manifest.schemaVersion, 1);
    assert.ok(manifest.revision.length >= 32);
    assert.ok(manifest.build && manifest.build.buildId, 'the manifest must carry build identity');
    assert.ok(manifestResponse.headers.etag, 'the manifest must be cache-validatable');
    const notModified = await request(port, '/api/commands/manifest', { headers: { 'If-None-Match': manifestResponse.headers.etag } });
    assert.equal(notModified.status, 304, 'an unchanged manifest must cost a 304');

    const preview = await request(port, '/api/commands/preview', {
      method: 'POST', body: { name: 'goto', args: ['10', '65', '10', '--mode=fast'] }
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.line, runtime.services.commands.serialize('goto', ['10', '65', '10', '--mode=fast']));
    assert.equal(preview.body.manifestVersion, manifest.revision);

    const before = runtime.services.commands.recent(5).length;
    const stale = await request(port, '/api/command', {
      method: 'POST', body: { name: 'status', args: [], manifestVersion: 'deadbeefdeadbeef' }
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'OUTDATED_INTERFACE');
    assert.equal(stale.body.manifestVersion, manifest.revision);
    assert.equal(runtime.services.commands.recent(5).length, before, 'a stale interface must not execute anything');

    const fresh = await request(port, '/api/command', {
      method: 'POST', body: { name: 'status', args: [], manifestVersion: manifest.revision, requestId: 'req-test-1' }
    });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.ok, true, 'HTTP 200 is not the success signal; this handler really succeeded');
    assert.equal(fresh.body.requestId, 'req-test-1');
    assert.equal(fresh.body.envelope.status, 'completed');
    assert.equal(typeof fresh.body.envelope.timings.durationMs, 'number');
    assert.ok(fresh.body.envelope.cancellation === null);

    const accepted = await request(port, '/api/command', {
      method: 'POST', body: { name: 'status', args: [], manifestVersion: manifest.revision, async: true }
    });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.accepted, true);
    assert.ok(accepted.body.job && accepted.body.job.id);
    let job = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const polled = await request(port, `/api/commands/jobs/${accepted.body.job.id}`);
      assert.equal(polled.status, 200);
      job = polled.body.job;
      if (job.terminal) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(job && job.terminal, 'the job must reach a terminal state');
    assert.ok(['completed', 'failed'].includes(job.state));
    assert.equal(job.requestId, accepted.body.requestId);

    const cancelled = await request(port, `/api/commands/jobs/${accepted.body.job.id}/cancel`, { method: 'POST', body: {} });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.handlerStopped, false, 'cancellation must not claim the handler stopped');
    assert.match(cancelled.body.note, /stop action/);

    const wrong = await request(port, '/api/command', {
      method: 'POST', body: { name: 'goto', args: ['1', '65', '1', '--mode=warp'], manifestVersion: manifest.revision }
    });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, 'ARGS');
  } finally {
    await dash.stop();
    await runtime.shutdown('test');
  }
});

test('a command added to the registry appears everywhere without a frontend edit; removal is equally automatic', async () => {
  const schema = await loadSchema();
  const base = handler().list();
  const revised = {
    name: 'survey',
    aliases: ['surveyor'],
    category: 'exploration',
    summary: 'Inspect a column without moving',
    usage: 'survey <x> <z>',
    examples: ['survey 10 -4'],
    dangerous: false,
    requiresConfirmation: false,
    args: [{ name: 'x', type: 'coordinates', required: true }, { name: 'z', type: 'coordinates', required: true }],
    argumentSchema: [],
    requiredArgs: [], optionalArgs: [], variants: [], subcommands: [],
    scope: 'none', readOnly: true, mutates: false, cancellable: false, createsTasks: false,
    confirmation: 'never', confirmSubcommands: [], values: {}, targetSource: null,
    page: 'navigation', palette: true, errorCodes: [],
    metadata: { args: [{ name: 'x', type: 'coordinates', required: true, position: 0 }, { name: 'z', type: 'coordinates', required: true, position: 1 }] }
  };
  const manifest = buildManifest({ commands: [...base, revised], facts: facts() });
  const entry = manifest.commands.find((command) => command.name === 'survey');
  assert.ok(entry, 'a new command must be in the manifest');
  assert.equal(entry.page, 'navigation');
  assert.ok(schema.searchCommands(manifest.commands, 'surveyor').some((command) => command.name === 'survey'));
  assert.ok(schema.commandsForPage(manifest.commands, 'navigation').some((command) => command.name === 'survey'));
  assert.equal(schema.buildFields(entry).fields.length, 2);
  const removed = buildManifest({ commands: base.filter((command) => command.name !== 'survey'), facts: facts() });
  assert.equal(removed.commands.find((command) => command.name === 'survey'), undefined);
  assert.notEqual(removed.revision, manifest.revision);
});

test('dangerous commands keep their confirmation contract in the manifest and the registry', async () => {
  const manifest = manifestOf();
  const duel = manifest.commands.find((command) => command.name === 'duel');
  assert.equal(duel.dangerous, true);
  assert.equal(duel.requiresConfirmation, true);
  assert.equal(duel.confirmation, 'always');
  assert.equal(duel.requirements.confirmation, true);
  assert.ok(duel.confirmationMessage, 'the UI needs the authored confirmation text');
  const storage = manifest.commands.find((command) => command.name === 'storage');
  assert.equal(storage.dangerous, true);
  assert.ok(storage.confirmationMessage);
  const schema = await loadSchema();
  const build = manifest.commands.find((command) => command.name === 'build');
  assert.equal(schema.confirmationRequired(build, ['status']), false, 'a status inspection must not prompt');
  assert.equal(schema.confirmationRequired(build, ['start', 'demo']), true, 'a destructive subcommand must prompt');
  assert.equal(schema.confirmationRequired(duel, []), true);
  assert.equal(schema.confirmationRequired(manifest.commands.find((command) => command.name === 'stop'), []), true);
  assert.equal(schema.confirmationRequired(manifest.commands.find((command) => command.name === 'team'), ['retreat']), true);
  assert.equal(schema.confirmationRequired(manifest.commands.find((command) => command.name === 'team'), ['state']), false);
  assert.equal(schema.confirmationRequired(manifest.commands.find((command) => command.name === 'goto'), ['1', '65', '1']), false);
  assert.equal(schema.confirmationRequired(manifest.commands.find((command) => command.name === 'status'), [], { registryRequired: true }), true,
    'a registry requirement always wins');
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const refused = await runtime.services.commands.executeStructured({
      name: 'duel', args: ['10101000', 'Steve'], source: 'dashboard', confirmed: false
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.result.code, 'CONFIRMATION_REQUIRED');
  } finally {
    await runtime.shutdown('test');
  }
});

test('website surfaces are generated from the manifest, not hand-written command strings', () => {
  const form = fs.readFileSync(path.join(FRONTEND, 'commandForm.js'), 'utf8');
  assert.match(form, /data-command-form/, 'the renderer must be schema-driven');
  assert.match(form, /Nothing to do/, 'an idle harvest is rendered as idle, not as a failure');
  assert.match(form, /idle \|\| deferred \? 'info'/, 'idle and deferred per-bot rows use the info tone');
  assert.match(form, /Deferred to teammates/, 'a fleet waiting on teammate leases is not called a failure');
  assert.match(form, /Partial result/, 'a mixed completed/idle fleet is partial, not failed');
  assert.doesNotMatch(form, /command\.name\s*===\s*'[a-z]+'/, 'the renderer must not special-case a command');
  const navigation = fs.readFileSync(path.join(FRONTEND, 'pages', 'navigation.js'), 'utf8');
  assert.match(navigation, /mountCommandForm\(previewForm, pathCommand/, 'preview uses the generated path interface');
  assert.match(navigation, /mountCommandForm\(executeForm, gotoCommand/, 'execute uses the generated goto interface');
  assert.doesNotMatch(navigation, /runCommand\(`/, 'no control may assemble a raw command line');
  assert.match(navigation, /data-command-open="return"/, 'movement controls open generated dialogs');
  const page = fs.readFileSync(path.join(FRONTEND, 'pages', 'commands.js'), 'utf8');
  assert.match(page, /state\.manifest/, 'the Command Centre reads the manifest');
  assert.match(page, /data-command-open/, 'every command row exposes its generated interface');
  const store = fs.readFileSync(path.join(FRONTEND, 'store.js'), 'utf8');
  assert.match(store, /api\.commandManifest\(/, 'the store must poll the manifest');
  assert.match(store, /OUTDATED_INTERFACE|refreshManifest/, 'the store must be able to rebuild after a stale rejection');
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'server.js'), 'utf8');
  assert.match(server, /'\/api\/commands\/manifest'/, 'the manifest endpoint must be served');
  assert.match(server, /OUTDATED_INTERFACE/, 'the server must refuse a stale interface');
});

/**
 * The structured entry point is what the dashboard control plane calls. It must
 * not launder an object argument into "[object Object]" or accept a truthy
 * non-boolean as confirmation.
 */
test('a structured invocation refuses non-primitive arguments and non-boolean confirmation', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const objectArg = await runtime.commands.executeStructured({ name: 'status', args: [{ a: 1 }], source: 'dashboard' });
    assert.equal(objectArg.ok, false, JSON.stringify(objectArg).slice(0, 200));
    assert.equal(objectArg.result.code, 'ARGS');
    assert.match(objectArg.result.error, /strings, numbers or booleans/);
    assert.doesNotMatch(JSON.stringify(objectArg), /\[object Object\]/);

    const arrayArg = await runtime.commands.executeStructured({ name: 'status', args: [['a']], source: 'dashboard' });
    assert.equal(arrayArg.result.code, 'ARGS');

    // Primitive arguments still work, and numbers keep their numeric form.
    const numeric = await runtime.commands.executeStructured({ name: 'goto', args: [1, 64, 2], source: 'dashboard' });
    assert.equal(numeric.line, 'goto 1 64 2');

    // A destructive command needs a boolean true, not the string "false"/"true".
    for (const confirmed of ['false', 'true', 1, 'yes']) {
      const refused = await runtime.commands.executeStructured({ name: 'site', args: ['clear'], source: 'dashboard', confirmed });
      assert.equal(refused.result.code, 'CONFIRMATION_REQUIRED', JSON.stringify({ confirmed, result: refused.result }).slice(0, 200));
    }
    const allowed = await runtime.commands.executeStructured({ name: 'site', args: ['clear'], source: 'dashboard', confirmed: true });
    assert.notEqual(allowed.result.code, 'CONFIRMATION_REQUIRED');
  } finally {
    await runtime.shutdown('test');
  }
});
