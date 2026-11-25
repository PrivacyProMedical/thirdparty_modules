// api loader & runner to ensure the cwd is correct in case the api method relies on relative path
import fs from 'node:fs';
import url from 'node:url';
import path from 'node:path';
import { fork } from 'node:child_process';

const REMOTE_API_NAME = Symbol('PMTaro remote native API name');
const remoteChildren = new Set();

process.once('exit', () => {
  for (const child of remoteChildren) {
    if (!child.killed) child.kill();
  }
});

function resolveNativeNodeExecutable() {
  const binary = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidates = [
    process.env.PMTARO_NODE_EXECUTABLE,
    process.resourcesPath && path.join(process.resourcesPath, 'dsh', 'runtime', binary),
    path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', '..', 'dsh', 'runtime', binary),
  ].filter(Boolean);
  return candidates.find(candidate => fs.existsSync(candidate)) || binary;
}

function errorInfo(error) {
  return {
    name: error?.name || 'Error',
    message: error?.message || String(error),
    stack: error?.stack || '',
    code: error?.code,
  };
}

function errorFromInfo(info) {
  const error = new Error(info?.message || 'Native module worker failed');
  if (info?.name) error.name = info.name;
  if (info?.stack) error.stack = info.stack;
  if (info?.code !== undefined) error.code = info.code;
  return error;
}

/**
 * Electron 44 does not expose the C-linkage
 * `node_api_get_module_file_name` symbol required by the Windows NAPI-9
 * addons. A regular Node process does, so run just the native module API in a
 * child process and proxy calls over advanced IPC. Job state remains inside
 * that child for the lifetime of the apiLoader instance.
 */
function createNativeApiClient(apiDir, entryFile) {
  let child = null;
  let readyPromise = null;
  let nextRequestId = 1;
  const pending = new Map();

  function rejectPending(error) {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  }

  function start() {
    if (child && child.connected) return readyPromise;
    const workerPath = path.join(path.dirname(url.fileURLToPath(import.meta.url)), 'nativeApiWorker.mjs');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    // The worker is a standalone Node process. Inheriting Electron's CLI flags
    // or user NODE_OPTIONS can make Node reject arguments and exit before the
    // worker sends its ready message.
    delete env.NODE_OPTIONS;
    child = fork(workerPath, [apiDir, entryFile], {
      execPath: resolveNativeNodeExecutable(),
      execArgv: [],
      env,
      // Electron embeds a different V8 from the standalone Node worker.
      // Advanced serialization carries V8's clone version and can fail during
      // deserialization across those runtimes. Module calls exchange JSON-safe
      // values, so the default structured IPC is both sufficient and portable.
      stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
      windowsHide: true,
    });
    let stderrTail = '';
    child.stderr?.on('data', chunk => {
      const text = String(chunk);
      process.stderr.write(text);
      stderrTail = `${stderrTail}${text}`.slice(-8000);
    });
    remoteChildren.add(child);
    readyPromise = new Promise((resolve, reject) => {
      const onReady = message => {
        if (message?.type === 'ready') {
          child.off('message', onReady);
          child.off('error', onError);
          resolve(message.functions);
        } else if (message?.type === 'fatal') {
          child.off('message', onReady);
          child.off('error', onError);
          reject(errorFromInfo(message.error));
        }
      };
      const onError = error => {
        child?.off('message', onReady);
        reject(error);
      };
      child.on('message', onReady);
      child.once('error', onError);
      child.once('exit', (code, signal) => {
        remoteChildren.delete(child);
        const detail = stderrTail.trim();
        const error = new Error(
          `Native module worker exited (${signal || `code ${code}`})${detail ? `:\n${detail}` : ''}`,
        );
        reject(error);
        rejectPending(error);
        child = null;
        readyPromise = null;
      });
    });
    child.on('message', message => {
      if (message?.type !== 'response') return;
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.ok) request.resolve(message.value);
      else request.reject(errorFromInfo(message.error));
    });
    return readyPromise;
  }

  async function invoke(name, args) {
    await start();
    const id = nextRequestId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.send({ type: 'invoke', id, name, args }, error => {
        if (!error) return;
        pending.delete(id);
        reject(error);
      });
    });
  }

  async function load() {
    const functions = await start();
    const api = {};
    for (const name of functions) {
      const fn = (...args) => invoke(name, args);
      Object.defineProperty(fn, REMOTE_API_NAME, { value: name });
      api[name] = fn;
    }
    return api;
  }

  return { load };
}

export function createApiLoader(apiDir, entryFile = 'index.js') {
  const nativeClient = process.platform === 'win32' && process.env.PMTARO_NATIVE_API_IN_PROCESS !== '1'
    ? createNativeApiClient(apiDir, entryFile)
    : null;
  const apiLoader = {
    async load() {
      if (this.api) return this.api;
      if (nativeClient) {
        this.api = await nativeClient.load();
        return this.api;
      }
      const cwd = process.cwd();
      process.chdir(apiDir);
      try {
        this.api = await import(url.pathToFileURL(path.join(apiDir, entryFile)).href);
      } finally {
        process.chdir(cwd);
      }
      return this.api;
    },
    run(apiFn) {
      if (apiFn?.[REMOTE_API_NAME]) {
        return (...args) => apiFn(...args);
      }
      return function (...args) {
        const cwd = process.cwd();
        process.chdir(apiDir);
        let res;
        try {
          res = apiFn(...args);
        } catch (err) {
          process.chdir(cwd);
          throw err;
        }
        if (typeof res?.then === 'function') {
          return res.finally(() => process.chdir(cwd));
        }
        process.chdir(cwd);
        return res;
      };
    },
    api: null,
  };
  return apiLoader;
}

const STANDARD_API_TYPES = new Set([
  'PATIENT',
  'STUDY',
  'SERIES',
  'INSTANCE',
  'FOLDER',
  'FILE',
  'STRING',
  'NUMBER',
  'BOOLEAN',
]);

const PYODIDE_DEFINED_FUNCTIONS_INTROSPECTION_SCRIPT = String.raw`
import inspect

def __pmt_defined_functions_introspection():
    defined = {}
    for name, obj in globals().items():
        if inspect.isfunction(obj) and getattr(obj, '__module__', None) == '__main__':
            try:
                signature = inspect.signature(obj)
            except Exception:
                continue
            defined[name] = {
                'parameters': [
                    {
                        'name': parameter.name,
                        'kind': parameter.kind.name,
                        'has_default': parameter.default is not inspect._empty,
                    }
                    for parameter in signature.parameters.values()
                ]
            }
    return {
        'defined_functions': defined,
    }

__pmt_defined_functions_introspection()
`;

const PYODIDE_MODULE_ENVIRONMENT_SETUP_SCRIPT = String.raw`
import sys

_module_dir = globals().get('__module_dir__')
if _module_dir and _module_dir not in sys.path:
  sys.path.insert(0, _module_dir)
`;

export class ModuleSchemaValidationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ModuleSchemaValidationError';
    this.code = details.code || 'MODULE_SCHEMA_VALIDATION_ERROR';
    this.phase = details.phase || 'load';
    this.functionName = details.functionName || null;
    this.details = details;
  }
}

export function initializePyodideModuleEnvironment(pyodide, mainPy) {
  const moduleDir = path.dirname(mainPy);
  const virtualModuleDir = buildVirtualModuleDir(moduleDir);
  mirrorPyodideModuleRoot(pyodide, moduleDir, virtualModuleDir);

  pyodide.globals.set('__file__', `${virtualModuleDir}/${path.basename(mainPy)}`);
  pyodide.globals.set('__module_dir__', virtualModuleDir);
  pyodide.runPython(PYODIDE_MODULE_ENVIRONMENT_SETUP_SCRIPT);
  return {
    __file__: `${virtualModuleDir}/${path.basename(mainPy)}`,
    __module_dir__: virtualModuleDir,
  };
}

function buildVirtualModuleDir(moduleDir) {
  return `/__pmt_module_api__/${moduleDir.replace(/[^a-zA-Z0-9._-]+/g, '_')}`;
}

function mirrorPyodideModuleRoot(pyodide, moduleDir, virtualModuleDir) {
  ensurePyodideDir(pyodide, virtualModuleDir);
  for (const entry of fs.readdirSync(moduleDir, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    const hostPath = path.join(moduleDir, entry.name);
    const virtualPath = `${virtualModuleDir}/${entry.name}`;
    pyodide.FS.writeFile(virtualPath, fs.readFileSync(hostPath));
  }
}

function ensurePyodideDir(pyodide, dirPath) {
  const parts = dirPath.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    try {
      pyodide.FS.mkdir(current);
    } catch {}
  }
}

export function inspectPyodideDefinedFunctions(pyodide) {
  const proxy = pyodide.runPython(PYODIDE_DEFINED_FUNCTIONS_INTROSPECTION_SCRIPT);
  try {
    if (proxy && typeof proxy.toJs === 'function') {
      return proxy.toJs({ dict_converter: Object.fromEntries });
    }
    return proxy;
  } finally {
    proxy?.destroy?.();
  }
}

export function createFreeModeModuleApi(sourceLabel, definedFunctions = {}) {
  return {
    mode: 'free',
    sourceLabel,
    moduleSchema: null,
    definedFunctions,
    exportedFunctions: {},
  };
}

export function readAndValidateModuleSchema(schemaPath, options = {}) {
  if (!(schemaPath && fs.existsSync(schemaPath))) {
    return null;
  }
  let schemaSource = '';
  try {
    schemaSource = fs.readFileSync(schemaPath, 'utf-8');
  } catch (error) {
    throwValidationError(`Failed to read module schema at '${schemaPath}'.`, {
      code: 'MODULE_SCHEMA_READ_FAILED',
      sourceLabel: options.sourceLabel || schemaPath,
      error,
    });
  }

  let moduleSchema = null;
  try {
    moduleSchema = JSON.parse(schemaSource);
  } catch (error) {
    throwValidationError(`Module schema at '${schemaPath}' must be valid JSON.`, {
      code: 'MODULE_SCHEMA_INVALID_JSON',
      sourceLabel: options.sourceLabel || schemaPath,
      error,
    });
  }

  return validateModuleSchema(moduleSchema, {
    ...options,
    sourceLabel: options.sourceLabel || schemaPath,
  });
}

export function validateModuleSchema(moduleSchema, options = {}) {
  const sourceLabel = options.sourceLabel || 'api/schema.json';
  const hasDefinedFunctions = Object.prototype.hasOwnProperty.call(options, 'definedFunctions');
  const definedFunctions = isPlainObject(options.definedFunctions)
    ? options.definedFunctions
    : {};

  if (!isPlainObject(moduleSchema)) {
    throwValidationError(`${sourceLabel} must be a JSON object.`, {
      code: 'MODULE_SCHEMA_INVALID_SHAPE',
      sourceLabel,
    });
  }

  if (moduleSchema.version !== 1) {
    throwValidationError(`${sourceLabel}.version must equal 1.`, {
      code: 'MODULE_SCHEMA_INVALID_VERSION',
      sourceLabel,
    });
  }

  if (!isPlainObject(moduleSchema.functions) || Object.keys(moduleSchema.functions).length === 0) {
    throwValidationError(`${sourceLabel}.functions must be a non-empty object.`, {
      code: 'MODULE_SCHEMA_INVALID_FUNCTIONS',
      sourceLabel,
    });
  }

  const exportedFunctions = {};
  for (const [functionName, functionDecl] of Object.entries(moduleSchema.functions)) {
    if (!functionName) {
      throwValidationError(`${sourceLabel}.functions contains an empty function name.`, {
        code: 'MODULE_SCHEMA_INVALID_FUNCTION_NAME',
        sourceLabel,
      });
    }
    if (!isPlainObject(functionDecl)) {
      throwValidationError(`Function declaration for '${functionName}' must be an object.`, {
        code: 'MODULE_SCHEMA_FUNCTION_SCHEMA_INVALID',
        sourceLabel,
        functionName,
      });
    }

    if (!Array.isArray(functionDecl.args)) {
      throwValidationError(`Function '${functionName}' must declare args as an array.`, {
        code: 'MODULE_SCHEMA_FUNCTION_SCHEMA_INVALID',
        sourceLabel,
        functionName,
      });
    }

    if (!isPlainObject(functionDecl.returns)) {
      throwValidationError(`Function '${functionName}' must declare returns as an object.`, {
        code: 'MODULE_SCHEMA_FUNCTION_SCHEMA_INVALID',
        sourceLabel,
        functionName,
      });
    }

    const normalizedArgs = functionDecl.args.map((argDecl, index) => normalizeArgumentDeclaration(argDecl, {
      functionName,
      sourceLabel,
      index,
    }));

    const definedMeta = definedFunctions[functionName];
    if (hasDefinedFunctions) {
      if (!definedMeta) {
        throwValidationError(`Declared function '${functionName}' was not found in defined_functions.`, {
          code: 'MODULE_SCHEMA_FUNCTION_NOT_FOUND',
          sourceLabel,
          functionName,
        });
      }

      const signatureParameters = Array.isArray(definedMeta.parameters) ? definedMeta.parameters : [];
      if (signatureParameters.some(parameter => ['VAR_POSITIONAL', 'VAR_KEYWORD'].includes(parameter.kind))) {
        throwValidationError(`Function '${functionName}' cannot use *args or **kwargs in standard mode.`, {
          code: 'MODULE_SCHEMA_FUNCTION_SIGNATURE_INVALID',
          sourceLabel,
          functionName,
        });
      }

      if (signatureParameters.length !== normalizedArgs.length) {
        throwValidationError(
          `Function '${functionName}' declaration args length (${normalizedArgs.length}) does not match the Python signature (${signatureParameters.length}).`,
          {
            code: 'MODULE_SCHEMA_FUNCTION_SIGNATURE_INVALID',
            sourceLabel,
            functionName,
          },
        );
      }

      normalizedArgs.forEach((argDecl, index) => {
        const signatureParameter = signatureParameters[index];
        if (signatureParameter?.name !== argDecl.name) {
          throwValidationError(
            `Function '${functionName}' declaration arg '${argDecl.name}' does not match Python signature parameter '${signatureParameter?.name || '<missing>'}'.`,
            {
              code: 'MODULE_SCHEMA_FUNCTION_SIGNATURE_INVALID',
              sourceLabel,
              functionName,
            },
          );
        }
      });
    }

    exportedFunctions[functionName] = {
      name: functionName,
      args: normalizedArgs,
      returns: normalizeReturnDeclaration(functionDecl.returns, {
        functionName,
        sourceLabel,
      }),
      ...(definedMeta ? { signature: definedMeta } : {}),
    };
  }

  return {
    mode: 'standard',
    sourceLabel,
    moduleSchema,
    definedFunctions,
    exportedFunctions,
  };
}

export function validateExportedFunctionCall(moduleApi, functionName, providedArgs = []) {
  const functionMeta = getExportedFunctionMeta(moduleApi, functionName);
  if (!Array.isArray(providedArgs)) {
    throwValidationError(`Call arguments for '${functionName}' must be an array.`, {
      code: 'EXPORT_API_ARGUMENTS_INVALID',
      phase: 'call',
      functionName,
      sourceLabel: moduleApi?.sourceLabel,
    });
  }
  if (providedArgs.length > functionMeta.args.length) {
    throwValidationError(`Function '${functionName}' received too many arguments. Expected ${functionMeta.args.length}, got ${providedArgs.length}.`, {
      code: 'EXPORT_API_ARGUMENTS_INVALID',
      phase: 'call',
      functionName,
      sourceLabel: moduleApi?.sourceLabel,
    });
  }

  const resolvedArgs = [];
  for (let index = 0; index < functionMeta.args.length; index++) {
    const argDecl = functionMeta.args[index];
    const rawValue = providedArgs[index];
    const wasProvided = index < providedArgs.length && rawValue !== undefined;

    if (!wasProvided) {
      if (Object.prototype.hasOwnProperty.call(argDecl, 'default')) {
        resolvedArgs.push(argDecl.default);
        continue;
      }
      if (!argDecl.required) {
        break;
      }
      throwValidationError(`Missing required argument '${argDecl.name}' for function '${functionName}'.`, {
        code: 'EXPORT_API_ARGUMENT_MISSING',
        phase: 'call',
        functionName,
        argumentName: argDecl.name,
        sourceLabel: moduleApi?.sourceLabel,
      });
    }

    validateTypedValue(argDecl.type, rawValue, {
      phase: 'call',
      functionName,
      argumentName: argDecl.name,
      sourceLabel: moduleApi?.sourceLabel,
      nullable: argDecl.nullable,
      direction: 'input',
    });
    resolvedArgs.push(rawValue);
  }

  return resolvedArgs;
}

export function validateExportedFunctionResult(moduleApi, functionName, result) {
  const functionMeta = getExportedFunctionMeta(moduleApi, functionName);
  const returnDecl = functionMeta.returns;

  if (returnDecl.kind === 'single') {
    validateTypedValue(returnDecl.type, result, {
      phase: 'call',
      functionName,
      sourceLabel: moduleApi?.sourceLabel,
      nullable: returnDecl.nullable,
      direction: 'output',
    });
    return result;
  }

  if (!isPlainObject(result)) {
    throwValidationError(`Function '${functionName}' must return an object with named fields.`, {
      code: 'EXPORT_API_RETURN_VALUE_INVALID',
      phase: 'call',
      functionName,
      sourceLabel: moduleApi?.sourceLabel,
    });
  }

  returnDecl.fields.forEach((fieldDecl) => {
    if (!(fieldDecl.name in result)) {
      throwValidationError(`Function '${functionName}' return is missing field '${fieldDecl.name}'.`, {
        code: 'EXPORT_API_RETURN_VALUE_INVALID',
        phase: 'call',
        functionName,
        sourceLabel: moduleApi?.sourceLabel,
      });
    }
    validateTypedValue(fieldDecl.type, result[fieldDecl.name], {
      phase: 'call',
      functionName,
      sourceLabel: moduleApi?.sourceLabel,
      nullable: fieldDecl.nullable,
      direction: 'output',
    });
  });

  return result;
}

/**
 * A cheap change stamp for a source file: mtime in milliseconds, plus the size.
 *
 * Used by the runtime's Python hot reload. `mtimeMs` alone is enough for editor
 * saves; folding the size in keeps a same-millisecond rewrite of a different
 * length from being missed on a coarse filesystem.
 */
function statStamp(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

export function createPyodideModuleRuntime({
  moduleDir,
  loadPyodide,
  sourceLabel,
  cExtensionPackages = [],
  wheelPackages = [],
}) {
  let mainPy = '';
  let py = '';
  let pyodide = null;
  let moduleApi = null;
  let moduleSchema = null;
  let pythonStamp = null;

  async function init(ctx) {
    if (pyodide || py || mainPy) {
      return pyodide;
    }

    if (ctx?.__file__) {
      mainPy = path.join(path.dirname(ctx.__file__), 'api', 'main.py');
    } else {
      mainPy = path.join(moduleDir, 'api', 'main.py');
    }

    if (mainPy && fs.existsSync(mainPy)) {
      py = fs.readFileSync(mainPy, 'utf-8');
      pythonStamp = statStamp(mainPy);
    }

    if (!py) {
      return pyodide;
    }

    const schemaPath = path.join(path.dirname(mainPy), 'schema.json');
    const moduleSchemaSnapshot = readAndValidateModuleSchema(schemaPath, {
      sourceLabel,
    });
    moduleSchema = moduleSchemaSnapshot?.moduleSchema || null;

    const packageCacheDir = path.join(path.dirname(mainPy), 'requirements');
    if (!fs.existsSync(packageCacheDir)) {
      fs.mkdirSync(packageCacheDir, { recursive: true });
    }

    pyodide = await loadPyodide({ packageCacheDir });
    await pyodide.loadPackage('micropip');
    const micropip = pyodide.pyimport('micropip');

    for (const pkg of cExtensionPackages) {
      await micropip.install(pkg);
    }

    for (const pkg of wheelPackages) {
      let whl = fs.readdirSync(packageCacheDir).find(
        file => (file.startsWith(`${pkg}-`) || file.startsWith(`${pkg}_`)) && file.endsWith('.whl')
      );
      if (whl) {
        whl = path.join(packageCacheDir, whl);
      }
      if (whl && fs.existsSync(whl)) {
        const tmp = `/tmp/${path.basename(whl)}`;
        pyodide.FS.writeFile(tmp, fs.readFileSync(whl));
        await micropip.install(`emfs://${tmp}`);
        pyodide.FS.unlink(tmp);
      } else {
        await micropip.install(pkg);
      }
    }

    initializePyodideModuleEnvironment(pyodide, mainPy);
    await pyodide.runPythonAsync(py);
    micropip.destroy();

    defineModuleApi();
    return pyodide;
  }

  /** (Re)validate the loaded Python functions against the schema in scope. */
  function defineModuleApi() {
    const inspection = inspectPyodideDefinedFunctions(pyodide);
    moduleApi = moduleSchema
      ? validateModuleSchema(moduleSchema, {
        sourceLabel,
        definedFunctions: inspection?.defined_functions || {},
      })
      : createFreeModeModuleApi(sourceLabel, inspection?.defined_functions || {});
    return moduleApi;
  }

  /**
   * Re-execute api/main.py when it changed on disk.
   *
   * Editing a module's Python used to require deactivating the module (and with
   * it the Pyodide interpreter): `init()` reads the source exactly once. That
   * made every algorithm change a reload, and in the packaged app a reload also
   * costs the interpreter boot plus the wheel installs.
   *
   * Reloading the SOURCE is cheap and safe in the same interpreter: it is the
   * same module run again, so previously defined functions are simply redefined.
   * Packages, packageCacheDir and the interpreter survive, and a signature change
   * is still caught because the schema is re-validated against the new functions.
   * A failed reload (syntax error, missing package) restores the previous
   * snapshot and throws, so a typo cannot leave the module silently dead.
   */
  async function reloadPythonIfChanged() {
    if (!pyodide || !mainPy) {
      return { reloaded: false };
    }
    let stamp;
    try {
      stamp = statStamp(mainPy);
    } catch {
      return { reloaded: false };
    }
    if (stamp === null || stamp === pythonStamp) {
      return { reloaded: false };
    }

    const previous = {
      py,
      pythonStamp,
      moduleSchema,
      moduleApi,
    };
    try {
      const source = fs.readFileSync(mainPy, 'utf-8');
      const schemaPath = path.join(path.dirname(mainPy), 'schema.json');
      const snapshot = readAndValidateModuleSchema(schemaPath, { sourceLabel });
      py = source;
      moduleSchema = snapshot?.moduleSchema || null;
      pythonStamp = stamp;
      initializePyodideModuleEnvironment(pyodide, mainPy);
      await pyodide.runPythonAsync(py);
      const api = defineModuleApi();
      return {
        reloaded: true,
        functions: Object.keys(api?.exportedFunctions || {}),
      };
    } catch (error) {
      py = previous.py;
      pythonStamp = previous.pythonStamp;
      moduleSchema = previous.moduleSchema;
      moduleApi = previous.moduleApi;
      throw Object.assign(
        new Error(`api/main.py changed but could not be reloaded: ${error?.message || error}`),
        { code: 'PYTHON_RELOAD_FAILED', sourceLabel },
      );
    }
  }

  function getPyodide() {
    return pyodide;
  }

  function getModuleApi() {
    return moduleApi;
  }

  function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function bridgeHostFileToVFS(hostPath, virtualPath) {
    pyodide.FS.writeFile(virtualPath, fs.readFileSync(hostPath));
    return virtualPath;
  }

  function bridgeFileFromVFS(virtualPath, hostPath) {
    fs.mkdirSync(path.dirname(hostPath), { recursive: true });
    fs.writeFileSync(hostPath, pyodide.FS.readFile(virtualPath));
    return hostPath;
  }

  function stageSeriesPayload(payload, label) {
    const cloned = cloneJson(payload);
    const seen = new Map();
    let counter = 0;

    function rewrite(node) {
      if (!node || typeof node !== 'object') {
        return;
      }
      Object.entries(node).forEach(([key, value]) => {
        if (key === 'filePath' && typeof value === 'string') {
          let virtualPath = seen.get(value);
          if (!virtualPath) {
            virtualPath = `/tmp/${label}_${counter++}_${path.basename(value)}`;
            bridgeHostFileToVFS(value, virtualPath);
            seen.set(value, virtualPath);
          }
          node[key] = virtualPath;
          return;
        }
        if (value && typeof value === 'object') {
          rewrite(value);
        }
      });
    }

    rewrite(cloned);
    return cloned;
  }

  function stageFilePayload(payload, label) {
    const cloned = cloneJson(payload);
    const selection = cloned?.selection;
    const hostPath = selection?.path || selection?.filePath;
    if (!hostPath) {
      throw new Error(`${label} must provide selection.path or selection.filePath.`);
    }
    const key = selection.path ? 'path' : 'filePath';
    const virtualPath = `/tmp/${label}_${Date.now()}_${path.basename(hostPath)}`;
    bridgeHostFileToVFS(hostPath, virtualPath);
    selection[key] = virtualPath;
    return cloned;
  }

  function stageFilePayloadToVirtualPath(filePayload, label) {
    const selection = filePayload?.selection;
    const hostPath = selection?.path || selection?.filePath;
    if (!hostPath) {
      throw new Error(`${label} must provide selection.path or selection.filePath.`);
    }
    const virtualPath = `/tmp/${label}_${Date.now()}_${path.basename(hostPath)}`;
    bridgeHostFileToVFS(hostPath, virtualPath);
    return virtualPath;
  }

  function bridgeOutputFilePayloadToHost(filePayload, hostOutputDir) {
    const selection = filePayload?.selection;
    const virtualPath = selection?.path;
    if (!(virtualPath && typeof virtualPath === 'string')) {
      return filePayload;
    }
    const outputName = selection?.name || path.basename(virtualPath);
    const hostPath = path.join(hostOutputDir, outputName);
    bridgeFileFromVFS(virtualPath, hostPath);
    return {
      ...filePayload,
      selection: {
        ...selection,
        path: hostPath,
      },
    };
  }

  /**
   * Copy a FOLDER return out of the Pyodide filesystem into a host directory.
   *
   * Python writes into the virtual path it was handed; a FOLDER payload describes
   * that directory. FILE returns have bridgeOutputFilePayloadToHost; a directory
   * return needs the same treatment for every child, which is what @pmt/smooth's
   * main.js does by hand. Nested children are created, files are copied, and the
   * returned payload points at real host paths.
   */
  function bridgeOutputFolderPayloadToHost(folderPayload, hostOutputDir) {
    const selection = folderPayload?.selection;
    if (!selection || typeof selection !== 'object') {
      return folderPayload;
    }
    const name = String(selection.name || 'output-folder');
    const hostDir = path.join(hostOutputDir, name);
    fs.mkdirSync(hostDir, { recursive: true });
    const children = Array.isArray(selection.children) ? selection.children : [];
    const bridged = children.map((child) => {
      const childName = String(child?.name || path.basename(String(child?.path || 'child')));
      const target = path.join(hostDir, childName);
      if (child?.isDirectory) {
        fs.mkdirSync(target, { recursive: true });
        // A directory child may describe its own contents; recurse so nested files
        // are copied too instead of leaving an empty host directory.
        const nested = Array.isArray(child.children) ? child.children : [];
        const bridgedNested = nested.map((entry) => {
          const nestedName = String(entry?.name || path.basename(String(entry?.path || 'file')));
          const nestedTarget = path.join(target, nestedName);
          if (entry?.isDirectory) {
            fs.mkdirSync(nestedTarget, { recursive: true });
            return { ...entry, path: nestedTarget };
          }
          if (entry?.path) bridgeFileFromVFS(entry.path, nestedTarget);
          return { ...entry, path: nestedTarget };
        });
        return { ...child, path: target, children: bridgedNested };
      }
      const virtualPath = child?.path;
      if (virtualPath && typeof virtualPath === 'string') {
        bridgeFileFromVFS(virtualPath, target);
      }
      return { ...child, path: target };
    });
    return {
      ...folderPayload,
      selection: {
        ...selection,
        name,
        path: hostDir,
        isDirectory: true,
        children: bridged,
      },
    };
  }

  function extOf(p) {
    const match = p.match(/(\.[^.]+)$/);
    return match ? match[1] : '';
  }

  function validateCall(functionName, providedArgs = []) {
    return validateExportedFunctionCall(moduleApi, functionName, providedArgs);
  }

  function validateResult(functionName, result) {
    return validateExportedFunctionResult(moduleApi, functionName, result);
  }

  async function invokePythonFunction(functionName, args = []) {
    // Hot reload: a save in the editor is picked up on the NEXT run, with no
    // module reload and no app restart.
    await reloadPythonIfChanged();
    const handler = pyodide.globals.get(functionName);
    const pyArgs = args.map(arg => arg == null ? null : pyodide.toPy(arg));
    const resultPy = handler(...pyArgs);
    const result = resultPy?.toJs ? resultPy.toJs({ dict_converter: Object.fromEntries }) : resultPy;

    handler.destroy?.();
    pyArgs.forEach(arg => arg?.destroy?.());
    resultPy.destroy?.();

    return result;
  }

  return {
    init,
    getPyodide,
    getModuleApi,
    cloneJson,
    bridgeHostFileToVFS,
    bridgeFileFromVFS,
    stageSeriesPayload,
    stageFilePayload,
    stageFilePayloadToVirtualPath,
    bridgeOutputFilePayloadToHost,
    bridgeOutputFolderPayloadToHost,
    extOf,
    validateCall,
    validateResult,
    invokePythonFunction,
    reloadPythonIfChanged,
  };
}

function normalizeArgumentDeclaration(argDecl, context) {
  if (!isPlainObject(argDecl)) {
    throwValidationError(`Argument declaration #${context.index + 1} for '${context.functionName}' must be an object.`, {
      code: 'EXPORT_API_FUNCTION_SCHEMA_INVALID',
      sourceLabel: context.sourceLabel,
      functionName: context.functionName,
    });
  }
  if (typeof argDecl.name !== 'string' || !argDecl.name) {
    throwValidationError(`Argument declaration #${context.index + 1} for '${context.functionName}' must define a non-empty name.`, {
      code: 'EXPORT_API_FUNCTION_SCHEMA_INVALID',
      sourceLabel: context.sourceLabel,
      functionName: context.functionName,
    });
  }
  if (!STANDARD_API_TYPES.has(argDecl.type)) {
    throwValidationError(`Argument '${argDecl.name}' for '${context.functionName}' must use a supported type.`, {
      code: 'EXPORT_API_FUNCTION_SCHEMA_INVALID',
      sourceLabel: context.sourceLabel,
      functionName: context.functionName,
    });
  }

  const required = Object.prototype.hasOwnProperty.call(argDecl, 'required') ? Boolean(argDecl.required) : true;
  const nullable = Object.prototype.hasOwnProperty.call(argDecl, 'nullable') ? Boolean(argDecl.nullable) : false;
  if (required && Object.prototype.hasOwnProperty.call(argDecl, 'default')) {
    throwValidationError(`Argument '${argDecl.name}' for '${context.functionName}' cannot define default while required is true.`, {
      code: 'EXPORT_API_FUNCTION_SCHEMA_INVALID',
      sourceLabel: context.sourceLabel,
      functionName: context.functionName,
    });
  }

  if (Object.prototype.hasOwnProperty.call(argDecl, 'default')) {
    validateTypedValue(argDecl.type, argDecl.default, {
      phase: 'load',
      functionName: context.functionName,
      argumentName: argDecl.name,
      sourceLabel: context.sourceLabel,
      nullable: nullable,
      direction: 'input',
      code: 'EXPORT_API_FUNCTION_SCHEMA_INVALID',
    });
  }

  return {
    name: argDecl.name,
    type: argDecl.type,
    required,
    nullable,
    ...(Object.prototype.hasOwnProperty.call(argDecl, 'default') ? { default: argDecl.default } : {}),
    ...(typeof argDecl.placeholder === 'string' ? { placeholder: argDecl.placeholder } : {}),
  };
}

function normalizeReturnDeclaration(returnDecl, context) {
  if (STANDARD_API_TYPES.has(returnDecl.type)) {
    return {
      kind: 'single',
      type: returnDecl.type,
      nullable: Object.prototype.hasOwnProperty.call(returnDecl, 'nullable') ? Boolean(returnDecl.nullable) : false,
    };
  }

  if (!Array.isArray(returnDecl.fields) || returnDecl.fields.length === 0) {
    throwValidationError(`Function '${context.functionName}' must declare returns as either { type } or non-empty { fields }.`, {
      code: 'EXPORT_API_FUNCTION_SCHEMA_INVALID',
      sourceLabel: context.sourceLabel,
      functionName: context.functionName,
    });
  }

  const fields = returnDecl.fields.map((fieldDecl, index) => {
    if (!isPlainObject(fieldDecl) || typeof fieldDecl.name !== 'string' || !fieldDecl.name) {
      throwValidationError(`Return field #${index + 1} for '${context.functionName}' must define a non-empty name.`, {
        code: 'EXPORT_API_FUNCTION_SCHEMA_INVALID',
        sourceLabel: context.sourceLabel,
        functionName: context.functionName,
      });
    }
    if (!STANDARD_API_TYPES.has(fieldDecl.type)) {
      throwValidationError(`Return field '${fieldDecl.name}' for '${context.functionName}' must use a supported type.`, {
        code: 'EXPORT_API_FUNCTION_SCHEMA_INVALID',
        sourceLabel: context.sourceLabel,
        functionName: context.functionName,
      });
    }
    return {
      name: fieldDecl.name,
      type: fieldDecl.type,
      nullable: Object.prototype.hasOwnProperty.call(fieldDecl, 'nullable') ? Boolean(fieldDecl.nullable) : false,
    };
  });

  return {
    kind: 'fields',
    fields,
  };
}

function getExportedFunctionMeta(moduleApi, functionName) {
  if (moduleApi?.mode !== 'standard') {
    throwValidationError(`Module API is not in standard mode; cannot access exported function '${functionName}'.`, {
      code: 'EXPORT_API_MODE_INVALID',
      functionName,
      sourceLabel: moduleApi?.sourceLabel,
    });
  }
  const functionMeta = moduleApi.exportedFunctions?.[functionName];
  if (!functionMeta) {
    throwValidationError(`Function '${functionName}' is not declared in exported_functions.`, {
      code: 'EXPORT_API_FUNCTION_NOT_EXPORTED',
      functionName,
      sourceLabel: moduleApi?.sourceLabel,
    });
  }
  return functionMeta;
}

function validateTypedValue(type, value, context) {
  if (value == null) {
    if (context.nullable) {
      return;
    }
    throwValidationError(buildTypeErrorMessage(type, value, context), {
      code: context.code || buildRuntimeTypeErrorCode(context.direction),
      phase: context.phase || 'call',
      functionName: context.functionName,
      argumentName: context.argumentName,
      sourceLabel: context.sourceLabel,
      expectedType: type,
      actualType: describeRuntimeType(value),
    });
  }

  switch (type) {
    case 'STRING':
      return ensure(typeof value === 'string', type, value, context);
    case 'NUMBER':
      return ensure(typeof value === 'number' && Number.isFinite(value), type, value, context);
    case 'BOOLEAN':
      return ensure(typeof value === 'boolean', type, value, context);
    case 'PATIENT':
      return validatePatientPayload(value, context);
    case 'STUDY':
      return validateStudyPayload(value, context);
    case 'SERIES':
      return validateSeriesPayload(value, context);
    case 'INSTANCE':
      return validateInstancePayload(value, context);
    case 'FOLDER':
      return validateFolderPayload(value, context);
    case 'FILE':
      return validateFilePayload(value, context);
    default:
      throwValidationError(`Unsupported standard API type '${type}'.`, {
        code: context.code || 'EXPORT_API_FUNCTION_SCHEMA_INVALID',
        phase: context.phase || 'load',
        functionName: context.functionName,
        sourceLabel: context.sourceLabel,
      });
  }
}

function validatePatientPayload(value, context) {
  validatePatientFamilyPayload(value, 'patient', 1, 1, context);
}

function validateStudyPayload(value, context) {
  validatePatientFamilyPayload(value, 'study', 2, 2, context);
}

function validateSeriesPayload(value, context) {
  validatePatientFamilyPayload(value, 'series', 3, 3, context);
}

function validateInstancePayload(value, context) {
  validatePatientFamilyPayload(value, 'instance', 4, 4, context);
  ensure(typeof value.selection.fileName === 'string', 'INSTANCE', value, context);
  ensure(typeof value.selection.filePath === 'string', 'INSTANCE', value, context);
}

function validatePatientFamilyPayload(value, slot, minKeys, level, context) {
  ensure(isPlainObject(value), slot.toUpperCase(), value, context);
  ensure(value.from === 'patient', slot.toUpperCase(), value, context);
  ensure(typeof value.root === 'string', slot.toUpperCase(), value, context);
  ensure(Array.isArray(value.keys) && value.keys.length >= minKeys, slot.toUpperCase(), value, context);
  ensure(isPlainObject(value.selection), slot.toUpperCase(), value, context);
  ensure(value.selection.slot === slot, slot.toUpperCase(), value, context);
  ensure(value.selection.level === level, slot.toUpperCase(), value, context);
  ensure(typeof value.selection.name === 'string', slot.toUpperCase(), value, context);
}

function validateFilePayload(value, context) {
  ensure(isPlainObject(value), 'FILE', value, context);
  const allowedFrom = context.direction === 'output' ? ['module'] : ['root', 'module'];
  ensure(allowedFrom.includes(value.from), 'FILE', value, context);
  ensure(isPlainObject(value.selection), 'FILE', value, context);
  ensure(value.selection.isFile === true, 'FILE', value, context);
  ensure(typeof value.selection.name === 'string', 'FILE', value, context);
  ensure(typeof value.selection.path === 'string', 'FILE', value, context);
}

function validateFolderPayload(value, context) {
  ensure(isPlainObject(value), 'FOLDER', value, context);
  const allowedFrom = context.direction === 'output' ? ['module'] : ['root', 'module'];
  ensure(allowedFrom.includes(value.from), 'FOLDER', value, context);
  ensure(isPlainObject(value.selection), 'FOLDER', value, context);
  ensure(value.selection.isDirectory === true, 'FOLDER', value, context);
  ensure(typeof value.selection.name === 'string', 'FOLDER', value, context);
  ensure(typeof value.selection.path === 'string', 'FOLDER', value, context);
  if (context.direction === 'output') {
    ensure(Array.isArray(value.selection.children), 'FOLDER', value, context);
  } else if (value.selection.children !== undefined) {
    ensure(Array.isArray(value.selection.children), 'FOLDER', value, context);
  }
}

function ensure(condition, expectedType, value, context) {
  if (condition) {
    return;
  }
  throwValidationError(buildTypeErrorMessage(expectedType, value, context), {
    code: context.code || buildRuntimeTypeErrorCode(context.direction),
    phase: context.phase || 'call',
    functionName: context.functionName,
    argumentName: context.argumentName,
    sourceLabel: context.sourceLabel,
    expectedType,
    actualType: describeRuntimeType(value),
  });
}

function buildTypeErrorMessage(expectedType, value, context) {
  const actualType = describeRuntimeType(value);
  if (context.argumentName) {
    return `Argument '${context.argumentName}' for function '${context.functionName}' must be ${expectedType}, got ${actualType}.`;
  }
  const base = `Function '${context.functionName}' must use ${expectedType}, got ${actualType}.`;
  // A single FILE/FOLDER return IS the payload; a dict of named fields only works
  // when the schema declares returns.fields. Name the keys the function returned and
  // the shape it should return — "got OBJECT" alone leaves the author guessing, and
  // returning {'my_file': payload} for a single FILE return is an easy mistake.
  if (context.direction === 'output' && (expectedType === 'FILE' || expectedType === 'FOLDER') && isPlainObject(value)) {
    const keys = Object.keys(value);
    const returnedKeys = keys.length ? keys.join(', ') : '(none)';
    const marker = expectedType === 'FILE' ? 'isFile: true' : 'isDirectory: true';
    return `${base} This function declares ONE ${expectedType} return, so return the ${expectedType} payload itself — `
      + `{ from: 'module', selection: { name, path, ${marker} } } — not an object of named fields. Returned keys: ${returnedKeys}.`;
  }
  return base;
}

function buildRuntimeTypeErrorCode(direction) {
  return direction === 'output'
    ? 'EXPORT_API_RETURN_VALUE_INVALID'
    : 'EXPORT_API_ARGUMENT_TYPE_INVALID';
}

function describeRuntimeType(value) {
  if (value === null) return 'NULL';
  if (value === undefined) return 'UNDEFINED';
  if (Array.isArray(value)) return 'ARRAY';
  if (typeof value === 'object') {
    if (typeof value?.from === 'string') {
      return `PAYLOAD(${value.from})`;
    }
    return 'OBJECT';
  }
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : 'NUMBER';
  return typeof value === 'string' ? 'STRING' : typeof value === 'boolean' ? 'BOOLEAN' : typeof value;
}

function throwValidationError(message, details = {}) {
  throw new ModuleSchemaValidationError(message, {
    ...details,
    code: details.code || 'MODULE_SCHEMA_VALIDATION_ERROR',
  });
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
