#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function parseCliArgs(argv) {
  const dirs = [];
  let sourceDir = ROOT_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      dirs.push(path.resolve(process.cwd(), argv[i + 1]));
      i += 1;
    } else if (argv[i] === '--source' && argv[i + 1]) {
      sourceDir = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
    }
  }
  if (dirs.length === 0) {
    dirs.push(path.join(sourceDir, 'dist'));
  }
  return { outDirs: dirs, sourceDir };
}

const { outDirs: CLI_OUT_DIRS, sourceDir: SOURCE_DIR } = parseCliArgs(
  process.argv.slice(2)
);
const IS_EXTERNAL_SOURCE = path.resolve(SOURCE_DIR) !== path.resolve(ROOT_DIR);

const pkg = JSON.parse(
  fs.readFileSync(path.join(SOURCE_DIR, 'package.json'), 'utf8')
);

// ---------------------------------------------------------------------------
// 1. TypeScript Program & AST-driven JSON Schema Extractor
// ---------------------------------------------------------------------------

const tsconfigPath = path.join(SOURCE_DIR, 'tsconfig.json');
const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
if (configFile.error) {
  throw new Error(
    ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n')
  );
}
const parsedConfig = ts.parseJsonConfigFileContent(
  configFile.config,
  ts.sys,
  SOURCE_DIR
);

const candidateProfileDir = path.join(
  SOURCE_DIR,
  'node_modules/@meticulous-home/espresso-profile/dist'
);
const profileDtsDir = fs.existsSync(candidateProfileDir)
  ? candidateProfileDir
  : path.join(ROOT_DIR, 'node_modules/@meticulous-home/espresso-profile/dist');
const profileEntry = path.join(profileDtsDir, 'index.d.ts');

const rootFiles = [...parsedConfig.fileNames, profileEntry];
const program = ts.createProgram(rootFiles, parsedConfig.options);
const checker = program.getTypeChecker();

const typesSource = program.getSourceFile(
  path.join(SOURCE_DIR, 'src/types.ts')
);
const indexSource = program.getSourceFile(
  path.join(SOURCE_DIR, 'src/index.ts')
);
if (!typesSource || !indexSource) {
  throw new Error(
    'Could not load src/types.ts or src/index.ts into TS program'
  );
}

function commentToString(comment) {
  if (!comment) return '';
  if (typeof comment === 'string') return comment.trim();
  return comment
    .map((part) => part.text)
    .join('')
    .trim();
}

function getJsDocText(node) {
  const tags = ts.getJSDocCommentsAndTags(node);
  const parts = [];
  for (const item of tags) {
    if (ts.isJSDoc(item) && item.comment) {
      parts.push(commentToString(item.comment));
    }
  }
  const joined = parts.filter(Boolean).join('\n\n').trim();
  return joined || undefined;
}

function getJsDocMeta(node, ownerLabel = 'declaration') {
  const prose = getJsDocText(node);
  const tagMap = new Map();
  for (const tag of ts.getJSDocTags(node)) {
    const name = tag.tagName.escapedText;
    const val = commentToString(tag.comment);
    tagMap.set(name, val || true);
  }

  let danger;
  if (tagMap.has('danger')) {
    const rawDanger = tagMap.get('danger');
    if (rawDanger !== 'caution' && rawDanger !== 'destructive') {
      throw new Error(
        `Invalid @danger value "${rawDanger}" on ${ownerLabel}. Expected "caution" or "destructive".`
      );
    }
    danger = rawDanger;
  }

  let example;
  if (typeof tagMap.get('example') === 'string') {
    const rawExample = tagMap
      .get('example')
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
    try {
      example = JSON.parse(rawExample);
    } catch {
      example = rawExample;
    }
  }

  return {
    prose,
    summary:
      typeof tagMap.get('summary') === 'string'
        ? tagMap.get('summary')
        : undefined,
    notes:
      typeof tagMap.get('notes') === 'string' ? tagMap.get('notes') : undefined,
    tag: typeof tagMap.get('tag') === 'string' ? tagMap.get('tag') : undefined,
    danger,
    localOnly: tagMap.has('localOnly') ? true : undefined,
    publicAuth: tagMap.has('publicAuth') ? true : undefined,
    deprecated: tagMap.has('deprecated') ? true : undefined,
    example,
    ignoreDocs: tagMap.has('ignoreDocs')
  };
}

function isDeprecatedNode(node) {
  return ts
    .getJSDocTags(node)
    .some((tag) => tag.tagName.escapedText === 'deprecated');
}

// Collect named schema declarations from src/types.ts and @meticulous-home/espresso-profile
const namedDeclarations = new Map();

const SKIP_SCHEMA_NAMES = new Set([
  'ReportRequestOptions',
  'CreateReportOptions',
  'ServerToClientEvents',
  'ClientToServerEvents',
  'PaginatedResponse',
  'VariablePointReference',
  'VariableExitTriggerReference',
  'VariableLimitReference',
  'VariableStageReference',
  'VariableReference'
]);

function collectDeclarationsFromSource(sf) {
  if (!sf) return;
  ts.forEachChild(sf, (node) => {
    if (
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node)
    ) {
      const name = node.name.text;
      if (!SKIP_SCHEMA_NAMES.has(name) && !namedDeclarations.has(name)) {
        namedDeclarations.set(name, node);
      }
    }
  });
}

collectDeclarationsFromSource(typesSource);
for (const sf of program.getSourceFiles()) {
  if (sf.fileName.startsWith(profileDtsDir)) {
    collectDeclarationsFromSource(sf);
  }
}

const builtSchemas = new Map();
const buildingSet = new Set();

function refSchema(name) {
  ensureNamedSchema(name);
  return { $ref: `#/components/schemas/${name}` };
}

function attachMeta(schema, meta) {
  const { description, deprecated } = meta;
  if (!description && !deprecated) return schema;
  // Avoid sibling keywords next to $ref for AsyncAPI 3.0 compatibility
  if (schema.$ref) {
    const wrapped = { allOf: [{ $ref: schema.$ref }] };
    if (description) wrapped.description = description;
    if (deprecated) wrapped.deprecated = true;
    return wrapped;
  }
  const copy = { ...schema };
  if (description && !copy.description) copy.description = description;
  if (deprecated) copy.deprecated = true;
  return copy;
}

function makeNullable(schema) {
  if (schema.$ref) {
    return { oneOf: [schema, { type: 'null' }] };
  }
  if (schema.oneOf) {
    const hasNull = schema.oneOf.some((item) => item.type === 'null');
    return hasNull
      ? schema
      : { ...schema, oneOf: [...schema.oneOf, { type: 'null' }] };
  }
  if (schema.enum && !schema.enum.includes(null)) {
    return {
      ...schema,
      type: Array.isArray(schema.type)
        ? [...new Set([...schema.type, 'null'])]
        : schema.type
          ? [schema.type, 'null']
          : undefined,
      enum: [...schema.enum, null]
    };
  }
  if (typeof schema.type === 'string' && schema.type !== 'null') {
    return { ...schema, type: [schema.type, 'null'] };
  }
  return { oneOf: [schema, { type: 'null' }] };
}

function convertTypeNode(typeNode) {
  if (!typeNode) return {};

  while (ts.isParenthesizedTypeNode(typeNode)) {
    typeNode = typeNode.type;
  }

  switch (typeNode.kind) {
    case ts.SyntaxKind.StringKeyword:
      return { type: 'string' };
    case ts.SyntaxKind.NumberKeyword:
      return { type: 'number' };
    case ts.SyntaxKind.BooleanKeyword:
      return { type: 'boolean' };
    case ts.SyntaxKind.NullKeyword:
      return { type: 'null' };
    case ts.SyntaxKind.AnyKeyword:
    case ts.SyntaxKind.UnknownKeyword:
      return {};
    case ts.SyntaxKind.ObjectKeyword:
      return { type: 'object', additionalProperties: true };
    case ts.SyntaxKind.VoidKeyword:
      return { type: 'null' };
    default:
      break;
  }

  if (ts.isLiteralTypeNode(typeNode)) {
    const lit = typeNode.literal;
    if (lit.kind === ts.SyntaxKind.NullKeyword) {
      return { type: 'null' };
    }
    if (lit.kind === ts.SyntaxKind.TrueKeyword) {
      return { type: 'boolean', enum: [true] };
    }
    if (lit.kind === ts.SyntaxKind.FalseKeyword) {
      return { type: 'boolean', enum: [false] };
    }
    if (ts.isStringLiteral(lit)) {
      return { type: 'string', enum: [lit.text] };
    }
    if (ts.isNumericLiteral(lit)) {
      return { type: 'number', enum: [Number(lit.text)] };
    }
  }

  if (ts.isArrayTypeNode(typeNode)) {
    return {
      type: 'array',
      items: convertTypeNode(typeNode.elementType)
    };
  }

  if (ts.isTupleTypeNode(typeNode)) {
    const elements = typeNode.elements.map((el) =>
      ts.isNamedTupleMember(el) ? convertTypeNode(el.type) : convertTypeNode(el)
    );
    const allSame =
      elements.length > 0 &&
      elements.every(
        (el) => JSON.stringify(el) === JSON.stringify(elements[0])
      );
    return {
      type: 'array',
      minItems: elements.length,
      maxItems: elements.length,
      items: allSame ? elements[0] : { oneOf: elements }
    };
  }

  if (ts.isTypeOperatorNode(typeNode)) {
    if (typeNode.operator === ts.SyntaxKind.KeyOfKeyword) {
      const resolved = checker.getTypeFromTypeNode(typeNode);
      if (resolved.isUnion()) {
        const values = resolved.types
          .filter((t) => t.isStringLiteral())
          .map((t) => t.value);
        if (values.length > 0) {
          return { type: 'string', enum: values };
        }
      }
      return { type: 'string' };
    }
    return convertTypeNode(typeNode.type);
  }

  if (ts.isUnionTypeNode(typeNode)) {
    const rawMembers = typeNode.types.filter(
      (t) => t.kind !== ts.SyntaxKind.UndefinedKeyword
    );
    const hasNull = rawMembers.some(
      (t) =>
        t.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isLiteralTypeNode(t) &&
          t.literal.kind === ts.SyntaxKind.NullKeyword)
    );
    const nonNull = rawMembers.filter(
      (t) =>
        t.kind !== ts.SyntaxKind.NullKeyword &&
        !(
          ts.isLiteralTypeNode(t) &&
          t.literal.kind === ts.SyntaxKind.NullKeyword
        )
    );

    // Check if all non-null members are string literals
    if (
      nonNull.length > 0 &&
      nonNull.every(
        (t) => ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)
      )
    ) {
      const values = nonNull.map((t) => t.literal.text);
      const base = { type: 'string', enum: values };
      return hasNull ? makeNullable(base) : base;
    }

    const converted = nonNull.map((t) => convertTypeNode(t));
    if (converted.length === 1) {
      return hasNull ? makeNullable(converted[0]) : converted[0];
    }
    const unionSchema = { oneOf: converted };
    return hasNull ? makeNullable(unionSchema) : unionSchema;
  }

  if (ts.isTypeLiteralNode(typeNode)) {
    return convertMembersToObjectSchema(typeNode.members);
  }

  if (ts.isTypeReferenceNode(typeNode)) {
    const typeName = ts.isIdentifier(typeNode.typeName)
      ? typeNode.typeName.text
      : typeNode.typeName.right.text;

    if (typeName === 'Array' || typeName === 'ReadonlyArray') {
      const arg = typeNode.typeArguments?.[0];
      return {
        type: 'array',
        items: arg ? convertTypeNode(arg) : {}
      };
    }

    if (typeName === 'Record') {
      const valArg = typeNode.typeArguments?.[1];
      if (valArg && valArg.kind === ts.SyntaxKind.NeverKeyword) {
        return {
          type: 'object',
          additionalProperties: false,
          description: 'Empty object `{}`'
        };
      }
      return {
        type: 'object',
        additionalProperties: valArg ? convertTypeNode(valArg) : true
      };
    }

    if (typeName === 'Partial' && typeNode.typeArguments?.[0]) {
      const inner = convertTypeNode(typeNode.typeArguments[0]);
      if (inner.$ref) {
        const refName = inner.$ref.split('/').pop();
        const target = builtSchemas.get(refName);
        if (target && target.type === 'object') {
          const { required: _req, ...rest } = target;
          return rest;
        }
      }
      const { required: _req, ...rest } = inner;
      return rest;
    }

    if (
      typeName === 'Omit' &&
      typeNode.typeArguments &&
      typeNode.typeArguments.length === 2
    ) {
      const inner = convertTypeNode(typeNode.typeArguments[0]);
      const omitted = new Set();
      const keyNode = typeNode.typeArguments[1];
      if (
        ts.isLiteralTypeNode(keyNode) &&
        ts.isStringLiteral(keyNode.literal)
      ) {
        omitted.add(keyNode.literal.text);
      } else if (ts.isUnionTypeNode(keyNode)) {
        for (const member of keyNode.types) {
          if (
            ts.isLiteralTypeNode(member) &&
            ts.isStringLiteral(member.literal)
          ) {
            omitted.add(member.literal.text);
          }
        }
      }
      const baseObj = inner.$ref
        ? builtSchemas.get(inner.$ref.split('/').pop())
        : inner;
      if (baseObj && baseObj.properties) {
        const properties = {};
        for (const [k, v] of Object.entries(baseObj.properties)) {
          if (!omitted.has(k)) properties[k] = v;
        }
        const required = (baseObj.required || []).filter(
          (k) => !omitted.has(k)
        );
        return {
          type: 'object',
          properties,
          ...(required.length > 0 ? { required } : {})
        };
      }
    }

    if (namedDeclarations.has(typeName)) {
      return refSchema(typeName);
    }
  }

  return {};
}

function convertMembersToObjectSchema(members, inheritedSchemas = []) {
  const properties = {};
  const required = [];
  let additionalProperties;

  for (const base of inheritedSchemas) {
    if (base.properties) {
      Object.assign(properties, base.properties);
    }
    if (base.required) {
      for (const reqKey of base.required) {
        if (!required.includes(reqKey)) required.push(reqKey);
      }
    }
    if (base.additionalProperties !== undefined) {
      additionalProperties = base.additionalProperties;
    }
  }

  for (const member of members) {
    if (ts.isPropertySignature(member) && member.name) {
      const propName =
        ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
          ? member.name.text
          : member.name.getText();
      const propSchema = member.type ? convertTypeNode(member.type) : {};
      const desc = getJsDocText(member);
      const deprecated = isDeprecatedNode(member);
      properties[propName] = attachMeta(propSchema, {
        description: desc,
        deprecated
      });

      const isOptional = Boolean(member.questionToken);
      if (!isOptional && !required.includes(propName)) {
        required.push(propName);
      } else if (isOptional && required.includes(propName)) {
        required.splice(required.indexOf(propName), 1);
      }
    } else if (ts.isIndexSignatureDeclaration(member) && member.type) {
      additionalProperties = convertTypeNode(member.type);
    }
  }

  const result = { type: 'object' };
  if (Object.keys(properties).length > 0) {
    result.properties = properties;
  }
  if (required.length > 0) {
    result.required = required;
  }
  if (additionalProperties !== undefined) {
    result.additionalProperties = additionalProperties;
  }
  return result;
}

function ensureNamedSchema(name) {
  if (builtSchemas.has(name)) return builtSchemas.get(name);
  if (buildingSet.has(name)) {
    return undefined;
  }
  const decl = namedDeclarations.get(name);
  if (!decl) {
    throw new Error(`Referenced unknown TypeScript declaration: ${name}`);
  }

  buildingSet.add(name);
  let schema = {};
  const description = getJsDocText(decl);
  const deprecated = isDeprecatedNode(decl);

  if (ts.isEnumDeclaration(decl)) {
    const values = [];
    for (const member of decl.members) {
      const val = checker.getConstantValue(member);
      if (val !== undefined) values.push(val);
    }
    schema = {
      type: typeof values[0] === 'number' ? 'number' : 'string',
      enum: values
    };
  } else if (ts.isTypeAliasDeclaration(decl)) {
    schema = convertTypeNode(decl.type);
  } else if (ts.isInterfaceDeclaration(decl)) {
    const inherited = [];
    if (decl.heritageClauses) {
      for (const clause of decl.heritageClauses) {
        if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
          for (const expr of clause.types) {
            const baseName = expr.expression.getText();
            if (namedDeclarations.has(baseName)) {
              const baseSchema = ensureNamedSchema(baseName);
              if (baseSchema) inherited.push(baseSchema);
            }
          }
        }
      }
    }
    schema = convertMembersToObjectSchema(decl.members, inherited);
  }

  if (description && !schema.$ref) schema.description = description;
  if (deprecated && !schema.$ref) schema.deprecated = true;
  if (schema.$ref && (description || deprecated)) {
    schema = attachMeta(schema, { description, deprecated });
  }

  buildingSet.delete(name);
  builtSchemas.set(name, schema);
  return schema;
}

// Build all discovered declarations upfront
for (const name of namedDeclarations.keys()) {
  ensureNamedSchema(name);
}

// Derived convenience schemas used by Api methods
builtSchemas.set('ProfileSummary', {
  ...convertTypeNode(
    ts.factory.createTypeReferenceNode('Omit', [
      ts.factory.createTypeReferenceNode('Profile'),
      ts.factory.createLiteralTypeNode(ts.factory.createStringLiteral('stages'))
    ])
  ),
  description:
    'Saved profile metadata without `stages`, returned by `GET /api/v1/profile/list` when `full=false`.'
});

builtSchemas.set('SettingsUpdateRequest', {
  ...convertTypeNode(
    ts.factory.createTypeReferenceNode('Partial', [
      ts.factory.createTypeReferenceNode('Settings')
    ])
  ),
  description:
    'Subset of user settings to update. Send only the keys to change; each value must match the stored type.'
});

builtSchemas.set('ManufacturingSettingsUpdateRequest', {
  ...convertTypeNode(
    ts.factory.createTypeReferenceNode('Partial', [
      ts.factory.createTypeReferenceNode('ManufacturingSettings')
    ])
  ),
  description: 'Subset of manufacturing settings to update.'
});

builtSchemas.set('WiFiConfigUpdateRequest', {
  ...convertTypeNode(
    ts.factory.createTypeReferenceNode('Partial', [
      ts.factory.createTypeReferenceNode('WiFiConfig')
    ])
  ),
  description: 'Wi-Fi mode or hotspot configuration fields to change.'
});

builtSchemas.set('HistorySearchRequest', {
  ...convertTypeNode(
    ts.factory.createTypeReferenceNode('Partial', [
      ts.factory.createTypeReferenceNode('HistoryQueryParams')
    ])
  ),
  description:
    'Optional filters and sorting options for searching shot history.'
});

builtSchemas.set('ReportDraftPatchRequest', {
  ...convertTypeNode(
    ts.factory.createTypeReferenceNode('Partial', [
      ts.factory.createTypeReferenceNode('ReportInfo')
    ])
  ),
  description: 'Fields to update on a local draft bug report.'
});

builtSchemas.set('PaginatedReportInfo', {
  type: 'object',
  required: ['content', 'size', 'page', 'hasMore'],
  properties: {
    content: {
      type: 'array',
      items: { $ref: '#/components/schemas/ReportInfo' }
    },
    size: { type: 'integer' },
    page: { type: 'integer' },
    hasMore: { type: 'boolean' }
  },
  description: 'Paginated list of bug reports stored on the machine.'
});

// ---------------------------------------------------------------------------
// 2. Shared Examples & Metadata (aligned with meticulous-web-ui Settings > API)
// ---------------------------------------------------------------------------

const USER_SETTING_KEYS = [
  'enable_sounds',
  'disallow_firmware_flashing',
  'disable_ui_features',
  'debug_shot_data_retention_days',
  'auto_start_shot',
  'auto_purge_after_shot',
  'tare_behavior',
  'disturbance_resilience',
  'partial_retraction',
  'heat_on_boot',
  'heating_timeout',
  'update_channel',
  'idle_screen',
  'reverse_scrolling',
  'allow_legacy_json',
  'shot_data_sharing',
  'report_contact_mail',
  'screen_brightness',
  'require_authorization',
  'allow_stage_skipping',
  'usb_mode',
  'timezone_sync',
  'time_zone',
  'ssh_enabled',
  'profile_order',
  'hostname_override',
  'clock_format_24_hour'
];

const SOUND_NAMES = [
  'startup',
  'heating_start',
  'heating_end',
  'brewing_start',
  'brewing_end',
  'abort',
  'idle',
  'notification'
];

const EXAMPLE_PROFILE_ID = '8b0d2f3e-5a41-4c6e-9d27-1f3a6b9c0e42';

const EXAMPLE_PROFILE = {
  id: EXAMPLE_PROFILE_ID,
  name: 'Classic 9 bar espresso',
  author: 'Meticulous',
  author_id: '00000000-0000-0000-0000-000000000000',
  previous_authors: [],
  temperature: 90,
  final_weight: 36,
  variables: [],
  display: { accentColor: '#F06018' },
  stages: [
    {
      key: 'pressure_1',
      name: 'Pressure',
      type: 'pressure',
      dynamics: {
        points: [
          [0, 9],
          [30, 9]
        ],
        over: 'time',
        interpolation: 'linear'
      },
      exit_triggers: [
        { type: 'time', value: 30, relative: true, comparison: '>=' },
        { type: 'weight', value: 36, relative: false, comparison: '>=' }
      ],
      limits: [{ type: 'flow', value: 4 }]
    }
  ]
};

function buildOperationBadges({ danger, localOnly }) {
  const badges = [];
  if (danger === 'destructive') {
    badges.push({
      name: 'Destructive',
      position: 'after',
      color: '#e34948'
    });
  } else if (danger === 'caution') {
    badges.push({
      name: 'Changes the machine',
      position: 'after',
      color: '#e09600'
    });
  }
  if (localOnly) {
    badges.push({
      name: 'Local only',
      position: 'after',
      color: '#3987e5'
    });
  }
  return badges;
}

function formatEndpointDescription({ localOnly, notes }) {
  const lines = [];
  if (localOnly) {
    lines.push(
      'Only software running on the machine itself (or via an SSH tunnel) can call this endpoint; non-loopback `X-Real-IP` requests through nginx answer `403`.'
    );
  }
  if (notes) {
    lines.push(notes);
  }
  return lines.join('\n\n');
}

function jsonContent(schema, example) {
  return {
    'application/json': {
      schema,
      ...(example !== undefined ? { example } : {})
    }
  };
}

const API_ERROR_REF = { $ref: '#/components/schemas/APIError' };

function errorResponse(description) {
  return {
    description,
    content: jsonContent(API_ERROR_REF)
  };
}

// ---------------------------------------------------------------------------
// 3. OpenAPI 3.1 Operations (strictly matching meticulous-typescript-api)
// ---------------------------------------------------------------------------

const OPENAPI_TAGS = [
  {
    name: 'Actions',
    description:
      'Trigger immediate physical or lifecycle actions on the machine (`start`, `stop`, `tare`, `preheat`, `continue`, `reset`, `calibration`).'
  },
  {
    name: 'Machine',
    description:
      'Device identity, firmware and repository versions, limited-access unlock, display backlight, system clock, and hardware self-tests.'
  },
  {
    name: 'Auth',
    description:
      'Optional device pairing, access approval prompts on the Dial, bearer token validation, and global device sign-out.'
  },
  {
    name: 'Settings',
    description:
      'User preferences, ESP32 brew parameters, system timezones, and manufacturing-mode options.'
  },
  {
    name: 'Profiles',
    description:
      'Create, list, load, inspect, and delete espresso profiles and their display images.'
  },
  {
    name: 'History',
    description:
      'Query recorded shots, inspect live or most-recent extractions, view lifetime statistics, and rate shots.'
  },
  {
    name: 'Wi-Fi',
    description:
      'Inspect network status, toggle AP/Client mode, scan nearby networks, connect, forget saved SSIDs, and fetch the connection QR code.'
  },
  {
    name: 'Updates',
    description:
      'Monitor OS OTA update progress and upload ESP32 firmware binaries.'
  },
  {
    name: 'Sounds',
    description:
      'List and preview UI sound effects and switch active sound themes.'
  },
  {
    name: 'Notifications',
    description:
      'Read active or historical machine notifications and submit user responses.'
  },
  {
    name: 'Reports',
    description:
      'Preflight, mint, dispatch, monitor, cancel, and download diagnostic bug-report bundles.'
  }
];

const OPERATIONS = [
  // ---- Actions ----
  {
    sdkMethods: ['executeAction'],
    tag: 'Actions',
    method: 'get',
    path: '/api/v1/action/{action}',
    operationId: 'executeAction',
    summary: 'Send an action to the machine',
    danger: 'caution',
    notes:
      '`start` brews the loaded profile (sending the last loaded one first if needed). `stop` ends the current profile. `continue` advances past an interactive stage prompt. `tare` zeroes the scale. `preheat` starts preheating the water cylinder. `reset` restarts the ESP32. `calibration` and `scale_master_calibration` run load-cell calibration routines. An unknown action answers `400` with `allowed_actions`.',
    parameters: [
      {
        name: 'action',
        in: 'path',
        required: true,
        description: 'Machine action to trigger.',
        schema: { $ref: '#/components/schemas/ActionType' },
        example: 'tare'
      }
    ],
    responses: {
      200: {
        description: 'Action accepted by the backend.',
        content: jsonContent(
          { $ref: '#/components/schemas/ActionResponse' },
          { status: 'ok', action: 'tare' }
        )
      },
      400: errorResponse('Unknown or disallowed action.'),
      409: errorResponse('Action cannot run in the current machine state.')
    }
  },

  // ---- Machine ----
  {
    sdkMethods: ['getDeviceInfo'],
    tag: 'Machine',
    method: 'get',
    path: '/api/v1/machine',
    operationId: 'getDeviceInfo',
    summary: 'Get machine info: name, serial, firmware and software versions',
    security: [],
    notes:
      'Includes repository branches and commits, version history, manufacturing flag, voltage, color, and capability flags. Accessible without a bearer token even when `require_authorization` is enabled.',
    responses: {
      200: {
        description: 'Machine hardware and software metadata.',
        content: jsonContent({ $ref: '#/components/schemas/DeviceInfo' })
      }
    }
  },
  {
    sdkMethods: ['unlockMachine'],
    tag: 'Machine',
    method: 'post',
    path: '/api/v1/machine/unlock',
    operationId: 'unlockMachine',
    summary: 'Unlock a limited-access machine with an unlock code',
    danger: 'caution',
    notes:
      "Only changes anything on machines in limited access (`update_channel` set to `'factory'`): a valid code moves the update channel to `'stable'`. A wrong code answers `403` (`INVALID_UNLOCK_CODE`); more than 10 failures in 60 s lock the endpoint for 30 s (`429` with `Retry-After`).",
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/UnlockMachineRequest' },
        { code: '12345' }
      )
    },
    responses: {
      200: {
        description: 'Machine unlocked and switched off the factory channel.',
        content: jsonContent(
          { $ref: '#/components/schemas/UnlockMachineResponse' },
          { status: 'ok', update_channel: 'stable', limited_access: false }
        )
      },
      400: errorResponse('Malformed request body (`INVALID_BODY`).'),
      403: errorResponse('Invalid unlock code (`INVALID_UNLOCK_CODE`).'),
      429: errorResponse('Too many failed attempts (`UNLOCK_THROTTLED`).')
    }
  },
  {
    sdkMethods: ['setBrightness'],
    tag: 'Machine',
    method: 'post',
    path: '/api/v1/machine/backlight',
    operationId: 'setBrightness',
    summary: 'Dim or fade the display backlight',
    danger: 'caution',
    notes:
      "`brightness` is `0` to `1` (clamped); `interpolation` is `'curve'` (default) or `'linear'`; `animation_time` is in seconds; optional `screen_brightness` previews an awake-screen brightness ceiling for this fade only without saving it. Success answers `200` with an empty body. Does nothing in emulation.",
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/BrightnessRequest' },
        { brightness: 0.5, interpolation: 'curve', animation_time: 1 }
      )
    },
    responses: {
      200: {
        description: 'Backlight command applied.'
      },
      400: errorResponse('Invalid backlight payload.')
    }
  },
  {
    sdkMethods: ['setTime'],
    tag: 'Machine',
    method: 'post',
    path: '/api/v1/machine/time',
    operationId: 'setTime',
    summary: 'Set the system date and time',
    danger: 'caution',
    notes:
      '`date` is an ISO 8601 timestamp string; timezone-aware timestamps are converted to the machine local time.',
    requestBody: {
      required: true,
      content: jsonContent(
        {
          type: 'object',
          required: ['date'],
          properties: {
            date: {
              type: 'string',
              format: 'date-time',
              description: 'ISO 8601 timestamp.'
            }
          }
        },
        { date: '2026-10-23T18:30:00Z' }
      )
    },
    responses: {
      200: {
        description: 'System clock updated.',
        content: jsonContent({ $ref: '#/components/schemas/Regions' })
      },
      400: errorResponse('Invalid ISO 8601 date string.')
    }
  },
  {
    sdkMethods: ['getRootPassword'],
    tag: 'Machine',
    method: 'get',
    path: '/api/v1/machine/root-password',
    operationId: 'getRootPassword',
    summary: "Get the machine's root password",
    localOnly: true,
    notes:
      "Returns the root SSH password in clear text (`'root'` when none is stored).",
    responses: {
      200: {
        description: 'Root password retrieved.',
        content: jsonContent(
          {
            type: 'object',
            required: ['status', 'root_password'],
            properties: {
              status: { type: 'string' },
              root_password: { type: 'string' }
            }
          },
          { status: 'ok', root_password: 'root' }
        )
      },
      403: errorResponse('Refused outside loopback (`X-Real-IP` not local).')
    }
  },
  {
    sdkMethods: ['requestTest'],
    tag: 'Machine',
    method: 'get',
    path: '/api/v1/test/{test}',
    operationId: 'requestTest',
    summary: 'Run a hardware self-test routine',
    danger: 'caution',
    notes: 'Triggers the requested on-machine hardware test (e.g. `speaker`).',
    parameters: [
      {
        name: 'test',
        in: 'path',
        required: true,
        description: 'Hardware test identifier.',
        schema: { $ref: '#/components/schemas/TestType' },
        example: 'speaker'
      }
    ],
    responses: {
      200: {
        description: 'Hardware test triggered.'
      },
      404: errorResponse('Unknown test name.')
    }
  },

  // ---- Auth ----
  {
    sdkMethods: ['validateToken'],
    tag: 'Auth',
    method: 'get',
    path: '/api/v1/auth/validate',
    operationId: 'validateToken',
    summary: 'Check whether this client may use the API',
    notes:
      'Answers `200` (`{required, local, token_valid, device}`) when requests from this caller are admitted, `401` (`UNAUTHORIZED`) when pairing is required, or `404` on older backends without device authorization.',
    responses: {
      200: {
        description: 'Caller is authorized or authorization is disabled.',
        content: jsonContent(
          { $ref: '#/components/schemas/TokenValidation' },
          { required: false, local: false, token_valid: false, device: null }
        )
      },
      401: errorResponse(
        'Device must pair before calling protected routes (`UNAUTHORIZED`).'
      ),
      404: errorResponse('Backend build predates device authorization.')
    }
  },
  {
    sdkMethods: ['requestAccess'],
    tag: 'Auth',
    method: 'post',
    path: '/api/v1/auth/request',
    operationId: 'requestAccess',
    summary: 'Ask for access: shows an Allow / Deny prompt on the machine',
    danger: 'caution',
    security: [],
    notes:
      'Answers `202` with `{id, expires_in: 60}`. Only someone physically at the machine can approve or deny. Poll the outcome with `GET /api/v1/auth/request/{id}`. Answers `409` (`REQUEST_PENDING`) while another prompt is active, `429` with `Retry-After` after more than 5 requests in 60 s, or `400` (`INVALID_REQUEST`) for an empty name.',
    requestBody: {
      required: true,
      content: jsonContent(
        {
          type: 'object',
          required: ['name'],
          properties: {
            name: {
              type: 'string',
              description: 'Human-readable device name shown on the Dial.'
            }
          }
        },
        { name: 'Chrome on macOS' }
      )
    },
    responses: {
      202: {
        description: 'Access prompt displayed on the machine.',
        content: jsonContent(
          { $ref: '#/components/schemas/AccessRequestResponse' },
          { id: 'req_01J9Z8K3M4', expires_in: 60 }
        )
      },
      400: errorResponse('Missing or empty device name (`INVALID_REQUEST`).'),
      404: errorResponse('Backend build predates device authorization.'),
      409: errorResponse(
        'Another access request is already pending (`REQUEST_PENDING`).'
      ),
      429: errorResponse(
        'Rate limited (`TOO_MANY_ATTEMPTS`, check `Retry-After`).'
      )
    }
  },
  {
    sdkMethods: ['getAccessRequest'],
    tag: 'Auth',
    method: 'get',
    path: '/api/v1/auth/request/{id}',
    operationId: 'getAccessRequest',
    summary: 'Poll an access request',
    security: [],
    notes:
      '`status` is `pending`, `denied`, `expired`, or `approved`; when `approved`, the response carries a one-time pairing `code` (valid for 10 minutes) to exchange via `POST /api/v1/auth/token`. Answers `404` (`NOT_FOUND`) for an unknown `id`.',
    parameters: [
      {
        name: 'id',
        in: 'path',
        required: true,
        description:
          'Access request ID returned by `POST /api/v1/auth/request`.',
        schema: { type: 'string' }
      }
    ],
    responses: {
      200: {
        description: 'Current status of the access request.',
        content: jsonContent(
          { $ref: '#/components/schemas/AccessRequestStatus' },
          { status: 'pending' }
        )
      },
      404: errorResponse('Unknown access request ID (`NOT_FOUND`).')
    }
  },
  {
    sdkMethods: ['exchangePairingCode'],
    tag: 'Auth',
    method: 'post',
    path: '/api/v1/auth/token',
    operationId: 'exchangePairingCode',
    summary: 'Exchange a pairing code for a device token',
    danger: 'caution',
    security: [],
    notes:
      'Spends the one-time pairing code and returns `{token, device: {id, name}}`. Pass `token` as `Authorization: Bearer <token>` on subsequent HTTP calls (and in Socket.IO `auth`). Answers `401` (`INVALID_CODE`) for an unknown, expired, or already-used code, `400` (`INVALID_REQUEST`) when `code` is missing, and `429` (`TOO_MANY_ATTEMPTS`) for 30 s after 10 failures in 60 s.',
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/TokenExchangeRequest' },
        { code: 'ABCD-EFGH', name: 'My laptop' }
      )
    },
    responses: {
      200: {
        description: 'Issued device bearer token.',
        content: jsonContent(
          { $ref: '#/components/schemas/TokenResponse' },
          {
            token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
            device: { id: 'dev_01', name: 'My laptop' }
          }
        )
      },
      400: errorResponse('Missing code (`INVALID_REQUEST`).'),
      401: errorResponse(
        'Unknown, expired, or spent pairing code (`INVALID_CODE`).'
      ),
      404: errorResponse('Backend build predates device authorization.'),
      429: errorResponse(
        'Too many failed code exchanges (`TOO_MANY_ATTEMPTS`).'
      )
    }
  },
  {
    sdkMethods: ['requestPairingCode'],
    tag: 'Auth',
    method: 'post',
    path: '/api/v1/auth/pairing',
    operationId: 'requestPairingCode',
    summary: 'Create a one-time pairing code (new or grant)',
    danger: 'caution',
    notes:
      "`mode=new` is local-only (used by the Dial's *Pair a device* screen and returns `403 LOCAL_ONLY` from LAN callers). `mode=grant` lets an already-paired device mint a one-time code for another device and requires a valid bearer token even when `require_authorization` is currently off (`401 UNAUTHORIZED` otherwise). Answers `200` with `{code, pair_url, expires_in: 600}`.",
    parameters: [
      {
        name: 'mode',
        in: 'query',
        required: true,
        description:
          '`new` from the machine itself (local-only), or `grant` from an already paired device.',
        schema: { $ref: '#/components/schemas/AuthPairingMode' },
        example: 'grant'
      }
    ],
    responses: {
      200: {
        description: 'One-time pairing code minted.',
        content: jsonContent(
          { $ref: '#/components/schemas/PairingCodeResponse' },
          {
            code: 'ABCD-EFGH',
            pair_url: 'http://meticulous.local/#pair=ABCDEFGH',
            expires_in: 600
          }
        )
      },
      400: errorResponse('Invalid mode parameter (`INVALID_MODE`).'),
      401: errorResponse(
        'Missing or invalid bearer token for `mode=grant` (`UNAUTHORIZED`).'
      ),
      403: errorResponse(
        '`mode=new` called from outside loopback (`LOCAL_ONLY`).'
      ),
      404: errorResponse('Backend build predates device authorization.')
    }
  },
  {
    sdkMethods: ['signOutAllDevices'],
    tag: 'Auth',
    method: 'post',
    path: '/api/v1/auth/sign_out_all',
    operationId: 'signOutAllDevices',
    summary: 'Sign out all paired devices',
    danger: 'destructive',
    localOnly: true,
    notes:
      'Rotates the machine signing key so every issued bearer token stops working immediately, and clears all open pairing codes and pending access requests.',
    responses: {
      200: {
        description: 'All issued tokens invalidated.',
        content: jsonContent(
          {
            type: 'object',
            required: ['status'],
            properties: { status: { type: 'string', enum: ['ok'] } }
          },
          { status: 'ok' }
        )
      },
      403: errorResponse('Refused outside loopback (`LOCAL_ONLY`).'),
      404: errorResponse('Backend build predates device authorization.')
    }
  },

  // ---- Settings ----
  {
    sdkMethods: ['getSettings'],
    tag: 'Settings',
    method: 'get',
    path: '/api/v1/settings',
    operationId: 'getSettings',
    summary: 'Get all user settings',
    responses: {
      200: {
        description: 'Current user settings dictionary.',
        content: jsonContent({ $ref: '#/components/schemas/Settings' })
      }
    }
  },
  {
    sdkMethods: ['getSettings'],
    tag: 'Settings',
    method: 'get',
    path: '/api/v1/settings/{settingName}',
    operationId: 'getSettingByName',
    summary: 'Get one user setting',
    notes:
      'Answers `{<settingName>: value}`; answers `404` for an unknown key.',
    parameters: [
      {
        name: 'settingName',
        in: 'path',
        required: true,
        description: 'Setting key to read.',
        schema: {
          type: 'string',
          enum: USER_SETTING_KEYS
        },
        example: 'enable_sounds'
      }
    ],
    responses: {
      200: {
        description: 'Single setting key/value pair.',
        content: jsonContent(
          { $ref: '#/components/schemas/SettingsUpdateRequest' },
          { enable_sounds: true }
        )
      },
      404: errorResponse('Unknown setting key.')
    }
  },
  {
    sdkMethods: ['updateSetting'],
    tag: 'Settings',
    method: 'post',
    path: '/api/v1/settings',
    operationId: 'updateSetting',
    summary: 'Change one or more user settings',
    danger: 'caution',
    notes:
      'Send only the keys to change; each value must keep the stored type (unknown key or wrong type answers `404` and nothing is saved). Answers all settings and emits the Socket.IO event `settings`. Side effects: `ssh_enabled` starts or stops SSH, `update_channel` changes the OTA channel, `time_zone` and `timezone_sync` change the system time zone, and `heating_timeout`, `auto_purge_after_shot`, `tare_behavior`, `disturbance_resilience`, and `partial_retraction` are pushed to the ESP32. `require_authorization` can only be changed on the machine itself (`403 LOCAL_ONLY` from anywhere else).',
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/SettingsUpdateRequest' },
        { enable_sounds: true, auto_purge_after_shot: true }
      )
    },
    responses: {
      200: {
        description: 'Updated settings dictionary.',
        content: jsonContent({ $ref: '#/components/schemas/Settings' })
      },
      403: errorResponse(
        'Attempted to change a local-only setting remotely (`LOCAL_ONLY`).'
      ),
      404: errorResponse('Unknown setting key or mismatched value type.')
    }
  },
  {
    sdkMethods: ['getTimezoneRegion'],
    tag: 'Settings',
    method: 'get',
    path: '/api/v1/timezones/{region_type}',
    operationId: 'getTimezoneRegion',
    summary: 'List time zone countries, or the cities of one country',
    notes:
      '`countries` filters by lowercase prefix of the country name; `cities` expects an exact country name returned by `countries`. Validation errors answer `403`.',
    parameters: [
      {
        name: 'region_type',
        in: 'path',
        required: true,
        description: 'Query countries or cities.',
        schema: { $ref: '#/components/schemas/regionType' },
        example: 'countries'
      },
      {
        name: 'filter',
        in: 'query',
        required: false,
        description:
          '`countries`: lowercase prefix of the country name. `cities`: exact country name as returned by `countries`.',
        schema: { type: 'string' },
        example: ''
      }
    ],
    responses: {
      200: {
        description: 'Matching countries or city-to-IANA timezone mappings.',
        content: jsonContent(
          { $ref: '#/components/schemas/Regions' },
          { countries: ['Mexico', 'Germany', 'United States'] }
        )
      },
      403: errorResponse('Invalid region type or unknown country filter.')
    }
  },
  {
    sdkMethods: ['getManufacturingMenuItems'],
    tag: 'Settings',
    method: 'get',
    path: '/api/v1/manufacturing',
    operationId: 'getManufacturingMenuItems',
    summary: 'Get the manufacturing settings schema for the Dial',
    notes:
      'Answers `204` with no body unless the machine is currently in manufacturing mode.',
    responses: {
      200: {
        description: 'Manufacturing UI menu schema.',
        content: jsonContent({
          $ref: '#/components/schemas/ManufacturingMenuItems'
        })
      },
      204: {
        description: 'Machine is not in manufacturing mode.'
      }
    }
  },
  {
    sdkMethods: ['updateManufacturingSettings'],
    tag: 'Settings',
    method: 'post',
    path: '/api/v1/manufacturing',
    operationId: 'updateManufacturingSettings',
    summary: 'Change manufacturing settings',
    danger: 'caution',
    notes:
      'Answers `410` outside manufacturing mode. Keys: `enabled`, `last_boot_mode`, `skip_stage`; each value must keep its stored type.',
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/ManufacturingSettingsUpdateRequest' },
        { skip_stage: false }
      )
    },
    responses: {
      200: {
        description: 'Updated manufacturing settings.',
        content: jsonContent({
          $ref: '#/components/schemas/ManufacturingSettings'
        })
      },
      410: errorResponse('Machine is not in manufacturing mode.')
    }
  },

  // ---- Profiles ----
  {
    sdkMethods: ['listProfiles', 'fetchAllProfiles'],
    tag: 'Profiles',
    method: 'get',
    path: '/api/v1/profile/list',
    operationId: 'listProfiles',
    summary: 'List saved profiles',
    notes:
      'When `full=false` (default, used by `api.listProfiles()`), each profile omits `stages`. When `full=true` (used by `api.fetchAllProfiles()`), full `Profile` objects including `stages` are returned. The Manual mode profile is omitted, and on a limited-access (`factory` channel) machine only the built-in simple profile is listed.',
    parameters: [
      {
        name: 'full',
        in: 'query',
        required: false,
        description: "Include each profile's `stages` array.",
        schema: { type: 'boolean', default: false },
        example: false
      }
    ],
    responses: {
      200: {
        description: 'Saved profiles list.',
        content: jsonContent({
          oneOf: [
            {
              type: 'array',
              items: { $ref: '#/components/schemas/ProfileSummary' }
            },
            {
              type: 'array',
              items: { $ref: '#/components/schemas/Profile' }
            }
          ]
        })
      }
    }
  },
  {
    sdkMethods: ['getDefaultProfiles'],
    tag: 'Profiles',
    method: 'get',
    path: '/api/v1/profile/defaults',
    operationId: 'getDefaultProfiles',
    summary: 'List the built-in default profiles',
    notes: 'Answers `{default: [...], community: [...]}`.',
    responses: {
      200: {
        description: 'Built-in default and community profile bundles.',
        content: jsonContent({
          oneOf: [
            { $ref: '#/components/schemas/DefaultProfiles' },
            {
              type: 'array',
              items: { $ref: '#/components/schemas/Profile' }
            }
          ]
        })
      }
    }
  },
  {
    sdkMethods: ['getProfile'],
    tag: 'Profiles',
    method: 'get',
    path: '/api/v1/profile/get/{profileId}',
    operationId: 'getProfile',
    summary: 'Get one profile by id',
    parameters: [
      {
        name: 'profileId',
        in: 'path',
        required: true,
        description: 'Profile UUID (hex digits and dashes).',
        schema: { type: 'string' },
        example: EXAMPLE_PROFILE_ID
      }
    ],
    responses: {
      200: {
        description: 'Full profile definition.',
        content: jsonContent(
          { $ref: '#/components/schemas/Profile' },
          EXAMPLE_PROFILE
        )
      },
      404: errorResponse('Profile not found.')
    }
  },
  {
    sdkMethods: ['saveProfile'],
    tag: 'Profiles',
    method: 'post',
    path: '/api/v1/profile/save',
    operationId: 'saveProfile',
    summary: 'Create or update a profile',
    danger: 'caution',
    notes:
      'A missing or empty `id` is assigned a new UUID. Validated against the espresso profile JSON schema (`400` on validation errors). Emits a `profile` Socket.IO event on success.',
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/Profile' },
        EXAMPLE_PROFILE
      )
    },
    responses: {
      200: {
        description: 'Saved profile and change identifier.',
        content: jsonContent({ $ref: '#/components/schemas/ProfileIdent' })
      },
      400: errorResponse('Profile schema validation error.')
    }
  },
  {
    sdkMethods: ['loadProfileFromJSON'],
    tag: 'Profiles',
    method: 'post',
    path: '/api/v1/profile/load',
    operationId: 'loadProfileFromJSON',
    summary:
      'Load a profile from the request body onto the machine without saving it',
    danger: 'caution',
    notes:
      'Answers `{name, id}`. Answers `409` when the machine is busy, `403` while the motor-stress alarm is active, or `400` for schema/variable errors. Does not start brewing.',
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/Profile' },
        EXAMPLE_PROFILE
      )
    },
    responses: {
      200: {
        description: 'Profile loaded into active memory.',
        content: jsonContent(
          { $ref: '#/components/schemas/ProfileShortIdent' },
          { id: EXAMPLE_PROFILE_ID, name: 'Classic 9 bar espresso' }
        )
      },
      400: errorResponse('Invalid profile schema or unresolved variables.'),
      403: errorResponse('Refused while motor-stress alarm is active.'),
      409: errorResponse('Machine is currently busy.')
    }
  },
  {
    sdkMethods: ['loadProfileByID'],
    tag: 'Profiles',
    method: 'get',
    path: '/api/v1/profile/load/{id}',
    operationId: 'loadProfileByID',
    summary: 'Load a saved profile onto the machine',
    danger: 'caution',
    notes:
      'Answers `{name, id}`; `409` when the machine is busy, `404` for an unknown `id`. Does not start the shot.',
    parameters: [
      {
        name: 'id',
        in: 'path',
        required: true,
        description: 'Saved profile UUID.',
        schema: { type: 'string' },
        example: EXAMPLE_PROFILE_ID
      }
    ],
    responses: {
      200: {
        description: 'Saved profile loaded onto the machine.',
        content: jsonContent(
          { $ref: '#/components/schemas/ProfileShortIdent' },
          { id: EXAMPLE_PROFILE_ID, name: 'Classic 9 bar espresso' }
        )
      },
      404: errorResponse('Unknown profile ID.'),
      409: errorResponse('Machine is currently busy.')
    }
  },
  {
    sdkMethods: ['deleteProfile'],
    tag: 'Profiles',
    method: 'delete',
    path: '/api/v1/profile/delete/{profileId}',
    operationId: 'deleteProfile',
    summary: 'Delete a profile',
    danger: 'destructive',
    notes:
      'Deletes the saved profile from disk and answers the deleted profile metadata.',
    parameters: [
      {
        name: 'profileId',
        in: 'path',
        required: true,
        description: 'Profile UUID to delete.',
        schema: { type: 'string' },
        example: EXAMPLE_PROFILE_ID
      }
    ],
    responses: {
      200: {
        description: 'Deleted profile metadata.',
        content: jsonContent({ $ref: '#/components/schemas/ProfileIdent' })
      },
      404: errorResponse('Unknown profile ID.')
    }
  },
  {
    sdkMethods: ['getLastProfile'],
    tag: 'Profiles',
    method: 'get',
    path: '/api/v1/profile/last',
    operationId: 'getLastProfile',
    summary: 'Get the last loaded profile',
    notes:
      'Answers `{profile, load_time}`, or `204` with no body when no profile has been loaded yet.',
    responses: {
      200: {
        description: 'Last loaded profile and timestamp.',
        content: jsonContent({ $ref: '#/components/schemas/LastProfileIdent' })
      },
      204: {
        description: 'No profile has been loaded yet.'
      }
    }
  },
  {
    sdkMethods: ['getProfileDefaultImages'],
    tag: 'Profiles',
    method: 'get',
    path: '/api/v1/profile/image',
    operationId: 'getProfileDefaultImages',
    summary: 'List the default profile image file names',
    responses: {
      200: {
        description: 'Array of available default profile image filenames.',
        content: jsonContent({ type: 'array', items: { type: 'string' } }, [
          '59894b10354b95395b434b49399966f2.png'
        ])
      }
    }
  },
  {
    sdkMethods: ['getProfileImage'],
    tag: 'Profiles',
    method: 'get',
    path: '/api/v1/profile/image/{image}',
    operationId: 'getProfileImage',
    summary: 'Get a profile image',
    security: [],
    notes:
      'Plain static file handler: sends no CORS headers, so it loads in `<img>` tags or same-origin requests, not cross-origin `fetch` calls.',
    parameters: [
      {
        name: 'image',
        in: 'path',
        required: true,
        description:
          "Image filename from a profile's `display.image` (e.g. `59894b10354b95395b434b49399966f2.png`).",
        schema: { type: 'string' },
        example: '59894b10354b95395b434b49399966f2.png'
      }
    ],
    responses: {
      200: {
        description: 'Binary profile image.',
        content: {
          'image/png': {
            schema: { type: 'string', format: 'binary' }
          }
        }
      },
      404: errorResponse('Image file not found.')
    }
  },

  // ---- History ----
  {
    sdkMethods: ['getHistoryShortListing'],
    tag: 'History',
    method: 'get',
    path: '/api/v1/history',
    operationId: 'getHistoryShortListing',
    summary: 'List recent shot history entries',
    notes:
      'Answers `{history: [...]}`. Also accepts optional query parameters (`query`, `ids`, `start_date`, `end_date`, `order_by`, `sort`, `max_results`, `dump_data`); `api.getHistoryShortListing()` calls it with defaults.',
    responses: {
      200: {
        description: 'Shot history listing.',
        content: jsonContent({
          $ref: '#/components/schemas/HistoryListingResponse'
        })
      }
    }
  },
  {
    sdkMethods: ['searchHistory'],
    tag: 'History',
    method: 'post',
    path: '/api/v1/history',
    operationId: 'searchHistory',
    summary: 'Search shot history with a JSON query',
    notes:
      'All fields are optional. Answers `{history: [...]}` (with `data` samples included when `dump_data` is `true`); answers `422` for invalid field types.',
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/HistorySearchRequest' },
        {
          query: '',
          ids: [],
          order_by: ['date'],
          sort: 'desc',
          max_results: 10,
          dump_data: false
        }
      )
    },
    responses: {
      200: {
        description: 'Matching shot history entries.',
        content: jsonContent({ $ref: '#/components/schemas/HistoryResponse' })
      },
      422: errorResponse('Validation error in history search parameters.')
    }
  },
  {
    sdkMethods: ['searchHistoricalProfiles'],
    tag: 'History',
    method: 'get',
    path: '/api/v1/history/search',
    operationId: 'searchHistoricalProfiles',
    summary: 'Autocomplete profile names found in shot history',
    parameters: [
      {
        name: 'query',
        in: 'query',
        required: true,
        description: 'Substring matched against historical profile names.',
        schema: { type: 'string' },
        example: 'Classic'
      }
    ],
    responses: {
      200: {
        description: 'Matching historical profile entries.',
        content: jsonContent({
          $ref: '#/components/schemas/HistoryListingResponse'
        })
      }
    }
  },
  {
    sdkMethods: ['getCurrentShot'],
    tag: 'History',
    method: 'get',
    path: '/api/v1/history/current',
    operationId: 'getCurrentShot',
    summary: 'Get the shot being recorded right now',
    notes: 'Answers `null` when no extraction is currently running.',
    responses: {
      200: {
        description: 'In-progress shot entry, or `null` while idle.',
        content: jsonContent(
          makeNullable({ $ref: '#/components/schemas/HistoryEntry' })
        )
      }
    }
  },
  {
    sdkMethods: ['getLastShot'],
    tag: 'History',
    method: 'get',
    path: '/api/v1/history/last',
    operationId: 'getLastShot',
    summary: 'Get the last recorded shot with its time-series data',
    responses: {
      200: {
        description:
          'Most recent recorded shot, or `null` if history is empty.',
        content: jsonContent(
          makeNullable({ $ref: '#/components/schemas/HistoryEntry' })
        )
      }
    }
  },
  {
    sdkMethods: ['getHistoryStatistics'],
    tag: 'History',
    method: 'get',
    path: '/api/v1/history/stats',
    operationId: 'getHistoryStatistics',
    summary: 'Get shot statistics and per-profile counts',
    responses: {
      200: {
        description: 'Aggregated shot history statistics.',
        content: jsonContent(
          { $ref: '#/components/schemas/HistoryStats' },
          {
            totalSavedShots: 42,
            byProfile: [
              { name: 'Classic 9 bar espresso', count: 42, profileVersions: 2 }
            ]
          }
        )
      }
    }
  },
  {
    sdkMethods: ['getShotRating'],
    tag: 'History',
    method: 'get',
    path: '/api/v1/history/rating/{shotId}',
    operationId: 'getShotRating',
    summary: "Get a shot's rating",
    parameters: [
      {
        name: 'shotId',
        in: 'path',
        required: true,
        description: 'Numeric database key or history entry ID.',
        schema: { type: 'integer' },
        example: 1
      }
    ],
    responses: {
      200: {
        description: 'Current rating for the shot.',
        content: jsonContent(
          { $ref: '#/components/schemas/ShotRatingResponse' },
          { shot_id: 1, rating: 'like' }
        )
      },
      404: errorResponse('Shot not found.')
    }
  },
  {
    sdkMethods: ['rateShot'],
    tag: 'History',
    method: 'post',
    path: '/api/v1/history/rating/{shotId}',
    operationId: 'rateShot',
    summary: 'Rate a shot',
    danger: 'caution',
    notes: "`rating` is `'like'`, `'dislike'`, or `null` (clears the rating).",
    parameters: [
      {
        name: 'shotId',
        in: 'path',
        required: true,
        description: 'Numeric database key or history entry ID.',
        schema: { type: 'integer' },
        example: 1
      }
    ],
    requestBody: {
      required: true,
      content: jsonContent(
        {
          type: 'object',
          required: ['rating'],
          properties: {
            rating: { $ref: '#/components/schemas/ShotRating' }
          }
        },
        { rating: 'like' }
      )
    },
    responses: {
      200: {
        description: 'Updated shot rating.',
        content: jsonContent(
          { $ref: '#/components/schemas/RateShotResponse' },
          { status: 'ok', shot_id: 1, rating: 'like' }
        )
      },
      404: errorResponse('Shot not found.')
    }
  },

  // ---- Wi-Fi ----
  {
    sdkMethods: ['getWiFiStatus'],
    tag: 'Wi-Fi',
    method: 'get',
    path: '/api/v1/wifi/config',
    operationId: 'getWiFiStatus',
    summary:
      'Get Wi-Fi mode, hotspot settings, connection status and known networks',
    notes:
      'Includes hotspot credentials and saved Wi-Fi networks. Replaced by a synthetic config in offline emulation.',
    responses: {
      200: {
        description: 'Current Wi-Fi configuration and system network status.',
        content: jsonContent({ $ref: '#/components/schemas/WifiStatus' })
      }
    }
  },
  {
    sdkMethods: ['setWiFiConfig'],
    tag: 'Wi-Fi',
    method: 'post',
    path: '/api/v1/wifi/config',
    operationId: 'setWiFiConfig',
    summary: 'Switch Wi-Fi mode or change the hotspot password',
    danger: 'destructive',
    notes:
      "`mode` is `'AP'` (hotspot) or `'CLIENT'`; `apPassword` changes the hotspot password. Switching to `'AP'` disconnects the machine from your local Wi-Fi network.",
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/WiFiConfigUpdateRequest' },
        { mode: 'CLIENT' }
      )
    },
    responses: {
      200: {
        description: 'Updated Wi-Fi configuration.',
        content: jsonContent({ $ref: '#/components/schemas/WiFiConfig' })
      },
      400: errorResponse('Invalid Wi-Fi configuration payload.')
    }
  },
  {
    sdkMethods: ['getWiFiQR'],
    tag: 'Wi-Fi',
    method: 'get',
    path: '/api/v1/wifi/config/qr.png',
    operationId: 'getWiFiQR',
    summary: 'Get a QR code PNG to join the hotspot or open the machine',
    notes:
      'In `AP` mode it encodes Wi-Fi hotspot credentials; in `CLIENT` mode it encodes the machine URL.',
    responses: {
      200: {
        description: 'PNG image of the Wi-Fi or machine URL QR code.',
        content: {
          'image/png': {
            schema: { type: 'string', format: 'binary' }
          }
        }
      }
    }
  },
  {
    sdkMethods: ['listAvailableWiFi'],
    tag: 'Wi-Fi',
    method: 'get',
    path: '/api/v1/wifi/list',
    operationId: 'listAvailableWiFi',
    summary: 'Scan and list nearby Wi-Fi networks',
    notes:
      'Triggers a wireless rescan (can take several seconds) and answers networks ordered by signal strength.',
    responses: {
      200: {
        description: 'Discovered nearby Wi-Fi networks.',
        content: jsonContent({
          type: 'array',
          items: { $ref: '#/components/schemas/WiFiNetwork' }
        })
      }
    }
  },
  {
    sdkMethods: ['connectToWiFi'],
    tag: 'Wi-Fi',
    method: 'post',
    path: '/api/v1/wifi/connect',
    operationId: 'connectToWiFi',
    summary: 'Connect to a Wi-Fi network',
    danger: 'caution',
    notes:
      '`type` is `OPEN` or `PSK` (`802.1X` is not yet supported). The machine leaves its current Wi-Fi network or hotspot while connecting.',
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/WiFiCredentials' },
        { ssid: 'MyNetwork', password: 'network-password', type: 'PSK' }
      )
    },
    responses: {
      200: {
        description: 'Connected to the requested Wi-Fi network.'
      },
      400: errorResponse('Connection failed or credentials invalid.')
    }
  },
  {
    sdkMethods: ['deleteWifi'],
    tag: 'Wi-Fi',
    method: 'post',
    path: '/api/v1/wifi/delete',
    operationId: 'deleteWifi',
    summary: 'Forget a saved Wi-Fi network',
    danger: 'destructive',
    requestBody: {
      required: true,
      content: jsonContent(
        {
          type: 'object',
          required: ['ssid'],
          properties: {
            ssid: { type: 'string', description: 'SSID of the saved network.' }
          }
        },
        { ssid: 'MyNetwork' }
      )
    },
    responses: {
      200: {
        description: 'Saved Wi-Fi network forgotten.'
      },
      404: errorResponse('SSID not found among saved networks.')
    }
  },

  // ---- Updates ----
  {
    sdkMethods: ['getOSStatus'],
    tag: 'Updates',
    method: 'get',
    path: '/api/v1/machine/OS_update_status',
    operationId: 'getOSStatus',
    summary: 'Get the OS OTA update progress',
    notes:
      'Answers `{progress, status, info}` where `status` is `IDLE`, `DOWNLOADING`, `INSTALLING`, `COMPLETE`, or `FAILED`. Live updates also stream over the Socket.IO `OSUpdate` event.',
    responses: {
      200: {
        description: 'Current OS update status.',
        content: jsonContent(
          { $ref: '#/components/schemas/OSStatusResponse' },
          { progress: 0, status: 'IDLE', info: '' }
        )
      }
    }
  },
  {
    sdkMethods: ['updateFirmware'],
    tag: 'Updates',
    method: 'post',
    path: '/api/v1/update/firmware',
    operationId: 'updateFirmware',
    summary: 'Upload and flash ESP32 firmware',
    danger: 'destructive',
    notes:
      'Flashes new realtime-core firmware onto the ESP32. Refused when `disallow_firmware_flashing` is enabled in user settings or while a shot is active.',
    requestBody: {
      required: true,
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            properties: {
              file: {
                type: 'string',
                format: 'binary',
                description: 'ESP32 firmware binary image.'
              }
            }
          }
        }
      }
    },
    responses: {
      200: {
        description: 'Firmware flashed successfully.'
      },
      400: errorResponse('Invalid multipart upload or firmware image.'),
      403: errorResponse('Firmware flashing is disabled by settings.')
    }
  },

  // ---- Sounds ----
  {
    sdkMethods: ['listSounds'],
    tag: 'Sounds',
    method: 'get',
    path: '/api/v1/sounds/list',
    operationId: 'listSounds',
    summary: 'List the sound names of the current theme',
    responses: {
      200: {
        description: 'Sound cue identifiers in the active theme.',
        content: jsonContent(
          { type: 'array', items: { type: 'string' } },
          SOUND_NAMES
        )
      }
    }
  },
  {
    sdkMethods: ['playSound'],
    tag: 'Sounds',
    method: 'get',
    path: '/api/v1/sounds/play/{sound}',
    operationId: 'playSound',
    summary: 'Play a sound',
    notes:
      'Answers `200` without playing audio when `enable_sounds` is `false`; answers `404` for a sound cue absent from the current theme.',
    parameters: [
      {
        name: 'sound',
        in: 'path',
        required: true,
        description: 'Sound cue name from `/api/v1/sounds/list`.',
        schema: { type: 'string', enum: SOUND_NAMES },
        example: 'notification'
      }
    ],
    responses: {
      200: {
        description: 'Sound playback triggered.'
      },
      404: errorResponse('Sound name not present in active theme.')
    }
  },
  {
    sdkMethods: ['listSoundThemes'],
    tag: 'Sounds',
    method: 'get',
    path: '/api/v1/sounds/theme/list',
    operationId: 'listSoundThemes',
    summary: 'List the available sound themes',
    responses: {
      200: {
        description: 'Installed sound theme names.',
        content: jsonContent({ type: 'array', items: { type: 'string' } }, [
          'default'
        ])
      }
    }
  },
  {
    sdkMethods: ['getSoundTheme'],
    tag: 'Sounds',
    method: 'get',
    path: '/api/v1/sounds/theme/get',
    operationId: 'getSoundTheme',
    summary: 'Get the current sound theme',
    notes:
      'Body is the bare theme name (e.g. `default`), even though the backend sends `Content-Type: application/json`.',
    responses: {
      200: {
        description: 'Active sound theme identifier.',
        content: {
          'text/plain': {
            schema: { type: 'string' },
            example: 'default'
          }
        }
      }
    }
  },
  {
    sdkMethods: ['setSoundTheme'],
    tag: 'Sounds',
    method: 'post',
    path: '/api/v1/sounds/theme/set/{theme}',
    operationId: 'setSoundTheme',
    summary: 'Set the active sound theme',
    danger: 'caution',
    parameters: [
      {
        name: 'theme',
        in: 'path',
        required: true,
        description: 'Theme name from `/api/v1/sounds/theme/list`.',
        schema: { type: 'string' },
        example: 'default'
      }
    ],
    responses: {
      200: {
        description: 'Sound theme updated.'
      },
      404: errorResponse('Unknown sound theme.')
    }
  },

  // ---- Notifications ----
  {
    sdkMethods: ['getNotifications'],
    tag: 'Notifications',
    method: 'get',
    path: '/api/v1/notifications',
    operationId: 'getNotifications',
    summary: 'List notifications',
    parameters: [
      {
        name: 'acknowledged',
        in: 'query',
        required: true,
        description:
          'When `true`, also include already-acknowledged notifications.',
        schema: { type: 'boolean', default: false },
        example: false
      }
    ],
    responses: {
      200: {
        description: 'Active (and optionally acknowledged) notifications.',
        content: jsonContent({
          type: 'array',
          items: { $ref: '#/components/schemas/NotificationItem' }
        })
      }
    }
  },
  {
    sdkMethods: ['acknowledgeNotification'],
    tag: 'Notifications',
    method: 'post',
    path: '/api/v1/notifications/acknowledge',
    operationId: 'acknowledgeNotification',
    summary: 'Answer and acknowledge a notification',
    danger: 'caution',
    notes:
      "`response` is one of the notification's `responses` choices (e.g. `Ok`, `Yes`, `No`, `Update`, `Skip`, `Abort`). Certain responses trigger machine actions (such as opening BLE Wi-Fi provisioning). Answers `404` for an unknown or already acknowledged `id`.",
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/AcknowledgeNotificationRequest' },
        { id: '<notification-id>', response: 'Ok' }
      )
    },
    responses: {
      200: {
        description: 'Notification acknowledged.'
      },
      404: errorResponse('Unknown or already acknowledged notification ID.')
    }
  },

  // ---- Reports ----
  {
    sdkMethods: ['getReportPreflight'],
    tag: 'Reports',
    method: 'get',
    path: '/api/v1/reports/preflight',
    operationId: 'getReportPreflight',
    summary: 'Run preflight checks before collecting a bug report',
    notes:
      'Checks serial number, free disk space, whether another collection is running, and optionally probes up to 4 URLs for network reachability.',
    parameters: [
      {
        name: 'probe',
        in: 'query',
        required: false,
        description: 'Up to 4 URLs for the machine to probe for reachability.',
        schema: {
          type: 'array',
          maxItems: 4,
          items: { type: 'string', format: 'uri' }
        }
      }
    ],
    responses: {
      200: {
        description: 'Preflight readiness report.',
        content: jsonContent({ $ref: '#/components/schemas/ReportPreflight' })
      }
    }
  },
  {
    sdkMethods: ['createReport'],
    tag: 'Reports',
    method: 'post',
    path: '/api/v1/reports/create',
    operationId: 'createReport',
    summary: 'Collect a diagnostic bug-report draft on the machine',
    danger: 'caution',
    notes:
      'Pass either `issueTime` (for a report initiated directly on the Dial) or `localID` of a previously dispatched report (never both). Collects logs, machine status, and debug shots into a compressed draft archive.',
    requestBody: {
      required: false,
      content: jsonContent(
        { $ref: '#/components/schemas/CreateReportRequest' },
        { issueTime: 1761244200 }
      )
    },
    responses: {
      200: {
        description: 'Draft report collected.',
        content: jsonContent({ $ref: '#/components/schemas/DraftInfo' })
      },
      400: errorResponse(
        'Invalid request body (`INVALID_BODY` or `INVALID_LOCAL_ID`).'
      ),
      409: errorResponse(
        'Another report collection is already in progress (`COLLECTION_IN_PROGRESS`).'
      ),
      507: errorResponse(
        'Not enough free disk space (`INSUFFICIENT_DISK_SPACE`).'
      )
    }
  },
  {
    sdkMethods: ['requestReport'],
    tag: 'Reports',
    method: 'post',
    path: '/api/v1/reports/request',
    operationId: 'requestReport',
    summary: 'Mint a report localID without starting collection',
    danger: 'caution',
    notes:
      'Pair with `POST /api/v1/reports/dispatch` so a mobile client can reserve an ID, obtain a support ticket, and hand collection/upload over to the Dial.',
    responses: {
      200: {
        description: 'Reserved `localID` and `machineID`.',
        content: jsonContent({ $ref: '#/components/schemas/DraftInfo' })
      }
    }
  },
  {
    sdkMethods: ['dispatchReport'],
    tag: 'Reports',
    method: 'post',
    path: '/api/v1/reports/dispatch',
    operationId: 'dispatchReport',
    summary: 'Queue a report for the Dial to collect and upload',
    danger: 'caution',
    notes:
      'Queues the report and emits `upload_report` over Socket.IO so the Dial collects the bundle and uploads it.',
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/ReportDispatch' },
        {
          localID: 'rep_01J9Z90000',
          ticket: 1042,
          description: 'Pressure spike during pre-infusion'
        }
      )
    },
    responses: {
      200: {
        description: 'Dispatched report event payload.',
        content: jsonContent({ $ref: '#/components/schemas/UploadReportEvent' })
      },
      400: errorResponse('Invalid dispatch body or duplicate `localID`.')
    }
  },
  {
    sdkMethods: ['getPendingReportDispatches'],
    tag: 'Reports',
    method: 'get',
    path: '/api/v1/reports/dispatch',
    operationId: 'getPendingReportDispatches',
    summary: 'List dispatched reports waiting for the Dial to collect',
    notes: 'Returned oldest-first inside `{content: [...]}`.',
    responses: {
      200: {
        description: 'Pending report dispatches.',
        content: jsonContent({
          type: 'object',
          required: ['content'],
          properties: {
            content: {
              type: 'array',
              items: { $ref: '#/components/schemas/UploadReportEvent' }
            }
          }
        })
      }
    }
  },
  {
    sdkMethods: ['getReportProgress'],
    tag: 'Reports',
    method: 'get',
    path: '/api/v1/reports/progress',
    operationId: 'getReportProgress',
    summary:
      'Get in-flight reports and reports completed within the last minute',
    notes:
      'Live stage updates also stream over the `report_progress` Socket.IO event. Backends predating report progress answer `404` (which `api.getReportProgress()` normalizes to `null`).',
    responses: {
      200: {
        description: 'Active and recently finished report progress entries.',
        content: jsonContent({
          type: 'object',
          required: ['content'],
          properties: {
            content: {
              type: 'array',
              items: { $ref: '#/components/schemas/ReportProgress' }
            }
          }
        })
      },
      404: errorResponse('Backend predates report progress tracking.')
    }
  },
  {
    sdkMethods: ['updateReportProgress'],
    tag: 'Reports',
    method: 'post',
    path: '/api/v1/reports/{localID}/progress',
    operationId: 'updateReportProgress',
    summary: 'Report uploader-side progress (ticketing, uploading, or failure)',
    danger: 'caution',
    parameters: [
      {
        name: 'localID',
        in: 'path',
        required: true,
        description: 'Report `localID`.',
        schema: { type: 'string' }
      }
    ],
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/ReportProgressUpdate' },
        { stage: 'uploading' }
      )
    },
    responses: {
      200: {
        description: 'Updated report progress state.',
        content: jsonContent({ $ref: '#/components/schemas/ReportProgress' })
      },
      404: errorResponse('Unknown `localID` (`UNKNOWN_LOCAL_ID`).')
    }
  },
  {
    sdkMethods: ['cancelReport'],
    tag: 'Reports',
    method: 'post',
    path: '/api/v1/reports/{localID}/cancel',
    operationId: 'cancelReport',
    summary: 'Cancel an in-flight bug report before upload starts',
    danger: 'caution',
    notes:
      'Once a report reaches `uploading` (or a final stage), cancellation answers `409` (`TOO_LATE_TO_CANCEL`). Cancelling an already-cancelled report is idempotent.',
    parameters: [
      {
        name: 'localID',
        in: 'path',
        required: true,
        description: 'Report `localID`.',
        schema: { type: 'string' }
      }
    ],
    responses: {
      200: {
        description: 'Cancelled report progress record.',
        content: jsonContent({ $ref: '#/components/schemas/ReportProgress' })
      },
      404: errorResponse('Unknown `localID` (`UNKNOWN_LOCAL_ID`).'),
      409: errorResponse(
        'Report is already uploading or finalized (`TOO_LATE_TO_CANCEL`).'
      )
    }
  },
  {
    sdkMethods: ['getReports'],
    tag: 'Reports',
    method: 'get',
    path: '/api/v1/reports/list',
    operationId: 'getReports',
    summary: 'List stored bug reports with pagination and optional FIQL filter',
    parameters: [
      {
        name: 'size',
        in: 'query',
        required: true,
        description: 'Page size.',
        schema: { type: 'integer', minimum: 1 },
        example: 20
      },
      {
        name: 'page',
        in: 'query',
        required: true,
        description: 'Zero-based page index.',
        schema: { type: 'integer', minimum: 0 },
        example: 0
      },
      {
        name: 'filter',
        in: 'query',
        required: false,
        description: 'Optional FIQL filter expression.',
        schema: { type: 'string' }
      }
    ],
    responses: {
      200: {
        description: 'Paginated report metadata.',
        content: jsonContent({
          $ref: '#/components/schemas/PaginatedReportInfo'
        })
      }
    }
  },
  {
    sdkMethods: ['getDraftReport'],
    tag: 'Reports',
    method: 'get',
    path: '/api/v1/reports/draft/{localID}',
    operationId: 'getDraftReport',
    summary: 'Download a collected draft report archive',
    parameters: [
      {
        name: 'localID',
        in: 'path',
        required: true,
        description: 'Draft report `localID`.',
        schema: { type: 'string' }
      }
    ],
    responses: {
      200: {
        description: 'Binary report bundle (`Uint8Array`).',
        content: {
          'application/octet-stream': {
            schema: { type: 'string', format: 'binary' }
          }
        }
      },
      404: errorResponse('Draft report not found (`UNKNOWN_LOCAL_ID`).')
    }
  },
  {
    sdkMethods: ['updateReport'],
    tag: 'Reports',
    method: 'put',
    path: '/api/v1/reports/draft/{id}',
    operationId: 'updateReport',
    summary: 'Update metadata on a draft bug report',
    danger: 'caution',
    parameters: [
      {
        name: 'id',
        in: 'path',
        required: true,
        description: 'Draft report `localID`.',
        schema: { type: 'string' }
      }
    ],
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/ReportDraftPatchRequest' },
        { description: 'Updated customer description', ticket: 1042 }
      )
    },
    responses: {
      200: {
        description: 'Updated draft report info.',
        content: jsonContent({ $ref: '#/components/schemas/ReportInfo' })
      },
      403: errorResponse(
        'Report can no longer be modified (`FORBIDDEN_UPDATE`).'
      ),
      404: errorResponse('Draft report not found (`UNKNOWN_LOCAL_ID`).')
    }
  },
  {
    sdkMethods: ['deleteDraftReport'],
    tag: 'Reports',
    method: 'delete',
    path: '/api/v1/reports/draft/{localID}',
    operationId: 'deleteDraftReport',
    summary: 'Delete a draft bug report bundle',
    danger: 'destructive',
    parameters: [
      {
        name: 'localID',
        in: 'path',
        required: true,
        description: 'Draft report `localID`.',
        schema: { type: 'string' }
      }
    ],
    responses: {
      200: {
        description: 'Draft report deleted.'
      },
      404: errorResponse('Draft report not found (`UNKNOWN_LOCAL_ID`).')
    }
  },
  {
    sdkMethods: ['markSubmittedReport'],
    tag: 'Reports',
    method: 'post',
    path: '/api/v1/reports/submit',
    operationId: 'markSubmittedReport',
    summary: 'Mark a draft bug report as uploaded and submitted',
    danger: 'caution',
    requestBody: {
      required: true,
      content: jsonContent(
        { $ref: '#/components/schemas/SubmitInfo' },
        {
          localID: 'rep_01J9Z90000',
          eventID: '5e2a4b8c9d0f4a1b8c3d2e1f0a9b8c7d',
          ticket: 1042
        }
      )
    },
    responses: {
      200: {
        description: 'Report marked as submitted.'
      },
      404: errorResponse('Draft report not found (`UNKNOWN_LOCAL_ID`).')
    }
  }
];

// ---------------------------------------------------------------------------
// 4. AsyncAPI 3.0 Socket.IO Channels & Operations
// ---------------------------------------------------------------------------

const ASYNCAPI_TAGS = [
  {
    name: 'Live Telemetry',
    description:
      'High-frequency brew status, sensor frames, heater countdowns, and legacy telemetry views streamed by the machine.'
  },
  {
    name: 'Machine Control',
    description:
      'Client-to-machine commands and physical encoder/button input events.'
  },
  {
    name: 'Profiles & UI Sync',
    description:
      'Profile CRUD notifications and synchronized Dial/App profile hover events.'
  },
  {
    name: 'System & Notifications',
    description:
      'Interactive notifications, settings-change signals, and OS OTA update progress.'
  },
  {
    name: 'Reports',
    description:
      'Mobile-to-Dial bug-report dispatch and live collection/upload progress events.'
  }
];

const SOCKET_EVENTS = [
  // Server -> Client (action: 'receive' from the SDK / client perspective)
  {
    sourceInterface: 'ServerToClientEvents',
    event: 'status',
    channelId: 'status',
    operationId: 'onStatus',
    action: 'receive',
    tag: 'Live Telemetry',
    title: 'Brew & machine status (status)',
    summary:
      'Receive live machine state, active profile timers, setpoints, and brew sensors',
    description:
      'Streamed continuously while connected (`MachineDataClientOptions.onStatus`). Carries pressure (`p`), flow (`f`), weight (`w`), temperature (`t`), gravimetric flow (`g`), current `MachineState`, and active controller setpoints.',
    messageName: 'StatusMessage',
    payload: { $ref: '#/components/schemas/StatusData' },
    example: {
      name: 'idle',
      sensors: { p: 0.0, f: 0.0, w: 0.1, t: 90.2, g: 0.0 },
      time: 0,
      profile_time: 0,
      profile: 'Classic 9 bar espresso',
      loaded_profile: 'Classic 9 bar espresso',
      id: EXAMPLE_PROFILE_ID,
      state: 'idle',
      extracting: false,
      setpoints: { temperature: 90 }
    }
  },
  {
    sourceInterface: 'ServerToClientEvents',
    event: 'sensors',
    channelId: 'sensors',
    operationId: 'onSensors',
    action: 'receive',
    tag: 'Live Telemetry',
    title: 'Full ESP32 sensor frame (sensors)',
    summary:
      'Receive the full realtime thermistor, motor, band-heater, and Kalman scale frame',
    description:
      'Full diagnostic sensor frame from the ESP32 (`ServerToClientEvents.sensors`). Supersedes the legacy partial `Temperatures`, `Communication`, and `Actuators` views.',
    messageName: 'MachineSensorsMessage',
    payload: { $ref: '#/components/schemas/MachineSensors' }
  },
  {
    sourceInterface: 'ServerToClientEvents',
    event: 'heater_status',
    channelId: 'heater_status',
    operationId: 'onHeaterStatus',
    action: 'receive',
    tag: 'Live Telemetry',
    title: 'Preheat countdown (heater_status)',
    summary: 'Receive remaining preheat seconds',
    description:
      'Emitted during preheat with the remaining time in seconds (`HeaterStatus`).',
    messageName: 'HeaterStatusMessage',
    payload: { $ref: '#/components/schemas/HeaterStatus' },
    example: 45
  },
  {
    sourceInterface: 'LegacyClientCallbacks',
    event: 'communication',
    channelId: 'communication',
    operationId: 'onCommunication',
    action: 'receive',
    tag: 'Live Telemetry',
    title: 'ADC & pressure frame (communication, legacy)',
    summary: 'Receive legacy pressure and raw ADC channel readings',
    description:
      'Legacy Socket.IO listener registered by `Api.connectToSocket()` when `options.onCommunication` is provided. Prefer `sensors` (`MachineSensors`) for new integrations.',
    messageName: 'CommunicationMessage',
    payload: { $ref: '#/components/schemas/Communication' }
  },
  {
    sourceInterface: 'LegacyClientCallbacks',
    event: 'actuators',
    channelId: 'actuators',
    operationId: 'onActuators',
    action: 'receive',
    tag: 'Live Telemetry',
    title: 'Motor & heater telemetry (actuators, legacy)',
    summary:
      'Receive legacy motor position, speed, power, current, and band-heater power',
    description:
      'Legacy Socket.IO listener registered by `Api.connectToSocket()` when `options.onActuators` is provided. Prefer `sensors` (`MachineSensors`) for new integrations.',
    messageName: 'ActuatorsMessage',
    payload: { $ref: '#/components/schemas/Actuators' }
  },
  {
    sourceInterface: 'ServerToClientEvents',
    event: 'button',
    channelId: 'button',
    operationId: 'onButton',
    action: 'receive',
    tag: 'Machine Control',
    title: 'Physical encoder & button input (button)',
    summary: 'Receive rotary encoder, tare, and context button events',
    description:
      'Emitted whenever the physical rotary dial, tare button, or context button on the machine is rotated, pressed, double-pressed, or held.',
    messageName: 'ButtonEventMessage',
    payload: { $ref: '#/components/schemas/ButtonEvent' },
    example: { type: 'ENCODER_CLOCKWISE', time_since_last_event: 120 }
  },
  {
    sourceInterface: 'ClientToServerEvents',
    event: 'action',
    channelId: 'action',
    operationId: 'emitAction',
    action: 'send',
    tag: 'Machine Control',
    title: 'Trigger machine action (action)',
    summary: 'Send a machine control action over Socket.IO',
    description:
      '> **Changes the machine**\n\nSocket.IO counterpart to `/api/v1/action/{action}`. Accepts `SocketActionType` values (`start`, `stop`, `tare`, `scale_master_calibration`, `preheat`, `continue`, `finish`, `home`, `purge`, `abort`).',
    messageName: 'SocketActionMessage',
    payload: { $ref: '#/components/schemas/SocketActionType' },
    example: 'tare'
  },
  {
    sourceInterface: 'ClientToServerEvents',
    event: 'calibrate',
    channelId: 'calibrate',
    operationId: 'emitCalibrate',
    action: 'send',
    tag: 'Machine Control',
    title: 'Calibration command (calibrate)',
    summary: 'Send a calibration command string to the backend',
    description:
      '> **Changes the machine**\n\nEmits a calibration command payload to the machine backend.',
    messageName: 'CalibrateCommandMessage',
    payload: { type: 'string' }
  },
  {
    sourceInterface: 'ServerToClientEvents',
    event: 'profile',
    channelId: 'profile',
    operationId: 'onProfile',
    action: 'receive',
    tag: 'Profiles & UI Sync',
    title: 'Profile change event (profile)',
    summary:
      'Receive notifications when a profile is created, updated, deleted, reloaded, or loaded',
    description:
      'Emitted whenever saved profiles or the currently loaded profile change on the machine.',
    messageName: 'ProfileUpdateMessage',
    payload: { $ref: '#/components/schemas/ProfileUpdate' },
    example: {
      change: 'load',
      profile_id: EXAMPLE_PROFILE_ID
    }
  },
  {
    sourceInterface: 'Both',
    event: 'profileHover',
    channelId: 'profileHover',
    operationId: 'onProfileHover',
    action: 'receive',
    tag: 'Profiles & UI Sync',
    title: 'Receive profile hover sync (profileHover)',
    summary:
      'Receive the currently highlighted profile from the Dial, mobile app, or backend',
    description:
      "The backend re-emits any client's `profileHover` event to every other connected client and sends its current selection (`from: 'backend'`) on initial connect.",
    messageName: 'ProfileHoverMessage',
    payload: { $ref: '#/components/schemas/ProfileHoverEvent' },
    example: { id: EXAMPLE_PROFILE_ID, from: 'dial', type: 'focus' }
  },
  {
    sourceInterface: 'Both',
    event: 'profileHover',
    channelId: 'profileHover',
    operationId: 'emitProfileHover',
    action: 'send',
    tag: 'Profiles & UI Sync',
    title: 'Broadcast profile hover (profileHover)',
    summary:
      'Broadcast which profile this client is focusing or scrolling through',
    description:
      'Sends a `ProfileHoverEvent` to synchronize profile selection across connected UIs.',
    messageName: 'ProfileHoverMessage',
    payload: { $ref: '#/components/schemas/ProfileHoverEvent' },
    example: { id: EXAMPLE_PROFILE_ID, from: 'app', type: 'focus' }
  },
  {
    sourceInterface: 'Both',
    event: 'notification',
    channelId: 'notification',
    operationId: 'onNotification',
    action: 'receive',
    tag: 'System & Notifications',
    title: 'Receive notification (notification)',
    summary: 'Receive a JSON-encoded NotificationItem prompt from the machine',
    description:
      'Note: on the wire, `ServerToClientEvents.notification` delivers a JSON-encoded string representing a `NotificationItem` object.',
    messageName: 'NotificationInboundMessage',
    payload: {
      type: 'string',
      description:
        'JSON-encoded `NotificationItem` (`{id, message, image?, responses?, timestamp}`).'
    },
    example: JSON.stringify({
      id: 'notif_01',
      message: 'Water tank is empty',
      responses: ['Ok'],
      timestamp: '2026-10-23T18:30:00Z'
    })
  },
  {
    sourceInterface: 'Both',
    event: 'notification',
    channelId: 'notification',
    operationId: 'emitNotificationAck',
    action: 'send',
    tag: 'System & Notifications',
    title: 'Acknowledge notification (notification)',
    summary:
      'Send a JSON-encoded AcknowledgeNotificationRequest over Socket.IO',
    description:
      '> **Changes the machine**\n\nOn the wire, `ClientToServerEvents.notification` expects a JSON-encoded string of `AcknowledgeNotificationRequest` (`{id, response}`).',
    messageName: 'NotificationAckMessage',
    payload: {
      type: 'string',
      description:
        'JSON-encoded `AcknowledgeNotificationRequest` (`{id, response}`).'
    },
    example: JSON.stringify({ id: 'notif_01', response: 'Ok' })
  },
  {
    sourceInterface: 'ServerToClientEvents',
    event: 'OSUpdate',
    channelId: 'OSUpdate',
    operationId: 'onOSUpdate',
    action: 'receive',
    tag: 'System & Notifications',
    title: 'OS update progress (OSUpdate)',
    summary: 'Receive live RAUC / OS OTA download and installation progress',
    description:
      'Streams `OSStatusResponse` updates while the machine downloads or installs a system image.',
    messageName: 'OSUpdateMessage',
    payload: { $ref: '#/components/schemas/OSStatusResponse' },
    example: { progress: 65, status: 'DOWNLOADING', info: 'Downloading bundle' }
  },
  {
    sourceInterface: 'ServerToClientEvents',
    event: 'settings',
    channelId: 'settings',
    operationId: 'onSettingsChanged',
    action: 'receive',
    tag: 'System & Notifications',
    title: 'Settings changed signal (settings)',
    summary: 'Receive an empty signal whenever settings change on the machine',
    description:
      'Payload is an empty object `{}`; re-fetch `GET /api/v1/settings` upon receipt to read the updated settings.',
    messageName: 'SettingsChangedMessage',
    payload: {
      type: 'object',
      additionalProperties: false,
      description: 'Empty object `{}` signaling that settings changed.'
    },
    example: {}
  },
  {
    sourceInterface: 'ServerToClientEvents',
    event: 'upload_report',
    channelId: 'upload_report',
    operationId: 'onUploadReport',
    action: 'receive',
    tag: 'Reports',
    title: 'Report dispatched to Dial (upload_report)',
    summary:
      'Receive a mobile bug-report dispatch queued for the Dial to collect and upload',
    description:
      'Emitted by `POST /api/v1/reports/dispatch` so the Dial collects the draft bundle for `localID` and uploads it.',
    messageName: 'UploadReportMessage',
    payload: { $ref: '#/components/schemas/UploadReportEvent' }
  },
  {
    sourceInterface: 'ServerToClientEvents',
    event: 'report_progress',
    channelId: 'report_progress',
    operationId: 'onReportProgress',
    action: 'receive',
    tag: 'Reports',
    title: 'Report stage progress (report_progress)',
    summary: 'Receive live stage transitions for in-flight bug reports',
    description:
      'Emitted whenever an in-flight bug report changes stage, updates `collecting_debug_shots` counts, finishes, fails, or is cancelled.',
    messageName: 'ReportProgressMessage',
    payload: { $ref: '#/components/schemas/ReportProgress' }
  }
];

// ---------------------------------------------------------------------------
// 5. AST Completeness Verification Guards
// ---------------------------------------------------------------------------

const NON_MACHINE_HTTP_METHODS = new Set([
  'checkUnauthorized',
  'setToken',
  'getToken',
  'disconnectSocket',
  'getSocket',
  'connectToSocket',
  'getProfileImageUrl',
  'getWiFiQRURL',
  'getMeticulousReportTracking'
]);

function extractHttpCallFromMethod(member) {
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const method = node.expression.name.text.toLowerCase();
      if (
        ['get', 'post', 'put', 'delete', 'patch'].includes(method) &&
        node.expression.expression
          .getText(indexSource)
          .includes('axiosInstance')
      ) {
        const firstArg = node.arguments[0];
        let routePath = null;
        if (firstArg) {
          const raw = firstArg.getText(indexSource);
          routePath = raw
            .replace(/^['"`]|['"`]$/g, '')
            .replace(/\$\{this\.version\}/g, 'v1')
            .replace(/\$\{encodeURIComponent\(([^)]+)\)\}/g, '{$1}')
            .replace(/\$\{([a-zA-Z0-9_]+)(?:\.toString\(\))?\}/g, '{$1}')
            .split('?')[0];
        }
        if (routePath && routePath.startsWith('/api/')) {
          found = { method, path: routePath, callNode: node };
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  if (member.body) visit(member.body);
  return found;
}

function extractResponseSchemaFromReturnType(typeNode) {
  if (!typeNode || !ts.isTypeReferenceNode(typeNode)) return null;
  const outerName = typeNode.typeName.getText(indexSource);
  if (outerName === 'Promise' && typeNode.typeArguments?.[0]) {
    return extractResponseSchemaFromReturnType(typeNode.typeArguments[0]);
  }
  if (
    (outerName === 'AxiosResponse' || outerName === 'ReportResult') &&
    typeNode.typeArguments?.[0]
  ) {
    const inner = typeNode.typeArguments[0];
    if (ts.isUnionTypeNode(inner)) {
      const nonError = inner.types.filter(
        (t) =>
          t.getText(indexSource) !== 'APIError' &&
          t.kind !== ts.SyntaxKind.VoidKeyword
      );
      if (nonError.length === 0) return null;
      if (nonError.length === 1) return convertTypeNode(nonError[0]);
      return { oneOf: nonError.map((t) => convertTypeNode(t)) };
    }
    if (inner.kind === ts.SyntaxKind.VoidKeyword) return null;
    return convertTypeNode(inner);
  }
  return convertTypeNode(typeNode);
}

function buildAutoOperationFromAst(methodName, member, jsdoc) {
  const http = extractHttpCallFromMethod(member);
  if (!http) return null;

  const proseLines = (jsdoc.prose || '').split(/\n\s*\n/).filter(Boolean);
  const summary =
    jsdoc.summary ||
    proseLines[0] ||
    `Call ${http.method.toUpperCase()} ${http.path}`;
  const notes =
    jsdoc.notes ||
    (jsdoc.summary ? jsdoc.prose : proseLines.slice(1).join('\n\n')) ||
    undefined;

  const pathParamNames = [...http.path.matchAll(/\{([^}]+)\}/g)].map(
    (m) => m[1]
  );
  const paramNodes = new Map(
    member.parameters.map((p) => [p.name.getText(indexSource), p])
  );
  const parameters = pathParamNames.map((pName) => {
    const pNode = paramNodes.get(pName);
    return {
      name: pName,
      in: 'path',
      required: true,
      schema: pNode?.type ? convertTypeNode(pNode.type) : { type: 'string' }
    };
  });

  let requestBody;
  if (
    ['post', 'put', 'patch'].includes(http.method) &&
    http.callNode.arguments[1]
  ) {
    const bodyArgText = http.callNode.arguments[1].getText(indexSource);
    const bodyParam = paramNodes.get(bodyArgText);
    if (bodyParam?.type) {
      requestBody = {
        required: !bodyParam.questionToken,
        content: jsonContent(convertTypeNode(bodyParam.type), jsdoc.example)
      };
    }
  }

  const resSchema = extractResponseSchemaFromReturnType(member.type);
  const responses = {
    200: resSchema
      ? {
          description: 'Success.',
          content: jsonContent(
            resSchema,
            !requestBody ? jsdoc.example : undefined
          )
        }
      : { description: 'Success.' }
  };

  return {
    sdkMethods: [methodName],
    tag: jsdoc.tag || 'Machine',
    method: http.method,
    path: http.path,
    operationId: methodName,
    summary,
    ...(jsdoc.danger ? { danger: jsdoc.danger } : {}),
    ...(jsdoc.localOnly ? { localOnly: true } : {}),
    ...(jsdoc.publicAuth ? { security: [] } : {}),
    ...(jsdoc.deprecated ? { deprecated: true } : {}),
    ...(notes ? { notes } : {}),
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(requestBody ? { requestBody } : {}),
    responses
  };
}

function verifyCoverageAgainstSource() {
  // 1. Inspect every method on class Api in src/index.ts, apply JSDoc overrides,
  //    and auto-extract any new JSDoc-documented HTTP methods.
  let apiClass;
  ts.forEachChild(indexSource, (node) => {
    if (ts.isClassDeclaration(node) && node.name?.text === 'Api') {
      apiClass = node;
    }
  });
  if (!apiClass) {
    throw new Error('Could not find `class Api` in src/index.ts');
  }

  const validOpenApiTags = new Set(OPENAPI_TAGS.map((t) => t.name));
  const validAsyncApiTags = new Set(ASYNCAPI_TAGS.map((t) => t.name));

  const actualMethods = new Map();
  for (const member of apiClass.members) {
    if (ts.isMethodDeclaration(member) && member.name) {
      const name = member.name.getText(indexSource);
      const jsdoc = getJsDocMeta(member, `Api.${name}()`);
      if (jsdoc.tag && !validOpenApiTags.has(jsdoc.tag)) {
        throw new Error(
          `Unknown @tag "${jsdoc.tag}" on Api.${name}(). Allowed HTTP tags: ${[...validOpenApiTags].join(', ')}.`
        );
      }
      actualMethods.set(name, { member, jsdoc });
    }
  }

  // Apply explicit JSDoc tag overrides (@summary, @notes, @tag, @danger, @localOnly, @publicAuth, @deprecated)
  // onto fallback OPERATIONS entries when present in src/index.ts.
  for (const op of OPERATIONS) {
    if (!op.sdkMethods || op.sdkMethods.length !== 1) continue;
    const info = actualMethods.get(op.sdkMethods[0]);
    if (!info) continue;
    const { jsdoc } = info;
    if (jsdoc.summary) op.summary = jsdoc.summary;
    if (jsdoc.notes) op.notes = jsdoc.notes;
    else if (jsdoc.summary && jsdoc.prose) op.notes = jsdoc.prose;
    if (jsdoc.tag) op.tag = jsdoc.tag;
    if (jsdoc.danger) op.danger = jsdoc.danger;
    if (jsdoc.localOnly) op.localOnly = true;
    if (jsdoc.publicAuth) op.security = [];
    if (jsdoc.deprecated) op.deprecated = true;
  }

  const documentedMethods = new Set(
    OPERATIONS.flatMap((op) => op.sdkMethods || [])
  );
  const autoOperations = [];

  for (const [methodName, { member, jsdoc }] of actualMethods.entries()) {
    if (
      documentedMethods.has(methodName) ||
      NON_MACHINE_HTTP_METHODS.has(methodName) ||
      jsdoc.ignoreDocs
    ) {
      continue;
    }
    const autoOp = buildAutoOperationFromAst(methodName, member, jsdoc);
    if (autoOp && (jsdoc.prose || jsdoc.summary)) {
      autoOperations.push(autoOp);
      continue;
    }
    throw new Error(
      `Api.${methodName}() in src/index.ts is undocumented. Add JSDoc (@summary / @tag) above Api.${methodName}() (or @ignoreDocs for non-HTTP helpers).`
    );
  }

  if (!IS_EXTERNAL_SOURCE) {
    for (const docMethod of documentedMethods) {
      if (!actualMethods.has(docMethod)) {
        throw new Error(
          `Fallback catalog method Api.${docMethod}() no longer exists on class Api in src/index.ts.`
        );
      }
    }
  }

  // 2. Inspect ServerToClientEvents and ClientToServerEvents in src/types.ts,
  //    apply JSDoc overrides, and auto-discover any newly added JSDoc-commented events.
  const activeSocketEvents = new Map([
    ['receive', new Set(['communication', 'actuators'])],
    ['send', new Set()]
  ]);
  const autoSocketEvents = [];

  const checkSocketInterface = (ifaceName, expectedAction) => {
    let iface;
    ts.forEachChild(typesSource, (node) => {
      if (ts.isInterfaceDeclaration(node) && node.name.text === ifaceName) {
        iface = node;
      }
    });
    if (!iface) {
      throw new Error(`Could not find interface ${ifaceName} in src/types.ts`);
    }
    for (const member of iface.members) {
      if (ts.isPropertySignature(member) && member.name) {
        const evName = member.name.getText(typesSource);
        const jsdoc = getJsDocMeta(member, `${ifaceName}.${evName}`);
        if (jsdoc.tag && !validAsyncApiTags.has(jsdoc.tag)) {
          throw new Error(
            `Unknown @tag "${jsdoc.tag}" on ${ifaceName}.${evName}. Allowed Socket.IO tags: ${[...validAsyncApiTags].join(', ')}.`
          );
        }
        activeSocketEvents.get(expectedAction).add(evName);

        const existing = SOCKET_EVENTS.find(
          (e) => e.action === expectedAction && e.event === evName
        );
        if (existing) {
          if (jsdoc.summary) existing.summary = jsdoc.summary;
          if (jsdoc.notes) existing.description = jsdoc.notes;
          else if (jsdoc.summary && jsdoc.prose)
            existing.description = jsdoc.prose;
          if (jsdoc.tag) existing.tag = jsdoc.tag;
          if (jsdoc.example !== undefined) existing.example = jsdoc.example;
          if (jsdoc.deprecated) existing.deprecated = true;
          continue;
        }

        // Auto-extract new socket event from `(data: PayloadType) => void` + JSDoc
        const fnType =
          member.type && ts.isFunctionTypeNode(member.type)
            ? member.type
            : null;
        const firstParam = fnType?.parameters?.[0];
        if (fnType && (jsdoc.prose || jsdoc.summary)) {
          const payload = firstParam?.type
            ? convertTypeNode(firstParam.type)
            : {};
          const summary = jsdoc.summary || jsdoc.prose.split(/\n\s*\n/)[0];
          const rawNotes = jsdoc.notes || jsdoc.prose || summary;
          const dangerPrefix =
            jsdoc.danger === 'destructive'
              ? '> **Destructive**\n\n'
              : jsdoc.danger === 'caution'
                ? '> **Changes the machine**\n\n'
                : '';
          const cap = evName.charAt(0).toUpperCase() + evName.slice(1);
          autoSocketEvents.push({
            sourceInterface: ifaceName,
            event: evName,
            channelId: evName,
            operationId:
              expectedAction === 'receive' ? `on${cap}` : `emit${cap}`,
            action: expectedAction,
            tag:
              jsdoc.tag ||
              (expectedAction === 'receive'
                ? 'Live Telemetry'
                : 'Machine Control'),
            title: `${evName}`,
            summary,
            description: `${dangerPrefix}${rawNotes}`,
            messageName: `${cap}${expectedAction === 'receive' ? 'Inbound' : 'Outbound'}Message`,
            payload,
            ...(jsdoc.example !== undefined ? { example: jsdoc.example } : {}),
            ...(jsdoc.deprecated ? { deprecated: true } : {})
          });
          continue;
        }

        throw new Error(
          `Socket event ${ifaceName}.${evName} in src/types.ts is undocumented. Add a JSDoc comment above it in src/types.ts.`
        );
      }
    }
  };

  checkSocketInterface('ServerToClientEvents', 'receive');
  checkSocketInterface('ClientToServerEvents', 'send');
  return {
    actualMethods: new Set(actualMethods.keys()),
    actualMethodMap: actualMethods,
    activeSocketEvents,
    autoOperations,
    autoSocketEvents
  };
}

const {
  actualMethods: ACTUAL_API_METHODS,
  actualMethodMap: ACTUAL_METHOD_MAP,
  activeSocketEvents: ACTIVE_SOCKET_EVENTS,
  autoOperations: AUTO_OPERATIONS,
  autoSocketEvents: AUTO_SOCKET_EVENTS
} = verifyCoverageAgainstSource();

function formatTsLiteral(value, indent = 0) {
  const pad = ' '.repeat(indent);
  const innerPad = ' '.repeat(indent + 2);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') {
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((v) => formatTsLiteral(v, indent + 2));
    const inline = `[${items.join(', ')}]`;
    if (inline.length <= 64 && !inline.includes('\n')) return inline;
    return `[\n${items.map((it) => `${innerPad}${it}`).join(',\n')}\n${pad}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return '{}';
    const formatted = entries.map(([k, v]) => {
      const keyStr = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)
        ? k
        : `'${k.replace(/'/g, "\\'")}'`;
      return `${keyStr}: ${formatTsLiteral(v, indent + 2)}`;
    });
    const inline = `{ ${formatted.join(', ')} }`;
    if (inline.length <= 68 && !inline.includes('\n')) return inline;
    return `{\n${formatted.map((f) => `${innerPad}${f}`).join(',\n')}\n${pad}}`;
  }
  return String(value);
}

function getBodyExample(op) {
  const jsonMedia = op.requestBody?.content?.['application/json'];
  return jsonMedia?.example;
}

function defaultForParamSchema(param) {
  if (param.example !== undefined) return param.example;
  const s = param.schema || {};
  if (s.default !== undefined) return s.default;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  if (s.$ref) {
    const target = builtSchemas.get(s.$ref.split('/').pop());
    if (Array.isArray(target?.enum) && target.enum.length > 0) {
      return target.enum[0];
    }
  }
  if (s.type === 'boolean') return false;
  if (s.type === 'integer' || s.type === 'number') return 1;
  if (param.name.toLowerCase().includes('localid')) {
    return 'rep_01J9Z90000';
  }
  if (param.name === 'id') {
    return 'req_01J9Z8K3M4';
  }
  return `<${param.name}>`;
}

function classifySdkReturnBinding(member) {
  const retText = member?.type ? member.type.getText(indexSource) : '';
  if (retText.includes('ReportResult<void>')) return 'const error = ';
  if (retText.includes('ReportResult<')) return 'const result = ';
  if (
    retText.includes('AxiosResponse<void') ||
    retText.includes('AxiosResponse<APIError | null>')
  ) {
    return '';
  }
  if (retText.includes('AxiosResponse<Blob>')) return 'const { data: blob } = ';
  return 'const { data } = ';
}

function buildSdkCodeSamples(op) {
  const methods = op.sdkMethods || [];
  if (methods.length === 0) return [];

  if (
    methods.length === 2 &&
    methods[0] === 'listProfiles' &&
    methods[1] === 'fetchAllProfiles'
  ) {
    const source = [
      "import Api from '@meticulous-home/espresso-api';",
      '',
      "const api = new Api(undefined, 'http://meticulous.local');",
      '',
      '// Metadata only (full=false)',
      'const { data: profiles } = await api.listProfiles();',
      '',
      '// Full profiles including stages (full=true)',
      'const { data: fullProfiles } = await api.fetchAllProfiles();'
    ].join('\n');
    return [
      {
        lang: 'typescript',
        label: 'TypeScript SDK (@meticulous-home/espresso-api)',
        source
      }
    ];
  }

  const methodName = methods[0];
  if (methodName === 'updateFirmware') {
    const source = [
      "import Api from '@meticulous-home/espresso-api';",
      '',
      "const api = new Api(undefined, 'http://meticulous.local');",
      'const formData = new FormData();',
      "formData.append('file', firmwareBlob, 'firmware.bin');",
      '',
      'await api.updateFirmware(formData);'
    ].join('\n');
    return [
      {
        lang: 'typescript',
        label: 'TypeScript SDK (@meticulous-home/espresso-api)',
        source
      }
    ];
  }

  const methodInfo = ACTUAL_METHOD_MAP.get(methodName);
  const member = methodInfo?.member;
  const opParams = op.parameters || [];
  const pathParams = opParams.filter((p) => p.in === 'path');
  const queryParams = opParams.filter((p) => p.in === 'query');
  const paramValues = new Map(
    opParams.map((p) => [p.name, defaultForParamSchema(p)])
  );
  const bodyExample = getBodyExample(op);

  const callArgs = [];
  if (member) {
    for (let idx = 0; idx < member.parameters.length; idx += 1) {
      const astParam = member.parameters[idx];
      const pTypeText = astParam.type ? astParam.type.getText(indexSource) : '';
      if (pTypeText.includes('ReportRequestOptions')) continue;

      if (ts.isObjectBindingPattern(astParam.name)) {
        if (bodyExample !== undefined) {
          callArgs.push(formatTsLiteral(bodyExample));
        }
        continue;
      }

      const astName = astParam.name.getText(indexSource);
      const isOptional = Boolean(
        astParam.questionToken || astParam.initializer
      );

      if (pTypeText === 'Date') {
        const iso =
          (bodyExample &&
            typeof bodyExample === 'object' &&
            bodyExample.date) ||
          '2026-10-23T18:30:00Z';
        callArgs.push(`new Date(${formatTsLiteral(iso)})`);
        continue;
      }

      if (pTypeText === 'PageParams') {
        const pageObj = {};
        for (const qp of queryParams) {
          if (qp.required || qp.example !== undefined) {
            pageObj[qp.name] = defaultForParamSchema(qp);
          }
        }
        callArgs.push(formatTsLiteral(pageObj));
        continue;
      }

      if (astName === 'probes') {
        callArgs.push("['https://meticuloushome.com']");
        continue;
      }

      if (paramValues.has(astName)) {
        callArgs.push(formatTsLiteral(paramValues.get(astName)));
        continue;
      }

      if (isOptional && opParams.length === 0 && bodyExample === undefined) {
        continue;
      }

      if (
        pathParams.length === 1 &&
        idx === 0 &&
        !paramValues.has(pathParams[0].name + '__used')
      ) {
        paramValues.set(pathParams[0].name + '__used', true);
        callArgs.push(formatTsLiteral(paramValues.get(pathParams[0].name)));
        continue;
      }

      if (
        queryParams.length === 1 &&
        astName === 'conditional' &&
        paramValues.has(queryParams[0].name)
      ) {
        callArgs.push(formatTsLiteral(paramValues.get(queryParams[0].name)));
        continue;
      }

      const isPrimitiveParam =
        !astParam.type ||
        astParam.type.kind === ts.SyntaxKind.StringKeyword ||
        astParam.type.kind === ts.SyntaxKind.NumberKeyword ||
        astParam.type.kind === ts.SyntaxKind.BooleanKeyword ||
        pTypeText === 'ShotRating';

      if (
        isPrimitiveParam &&
        bodyExample &&
        typeof bodyExample === 'object' &&
        !Array.isArray(bodyExample) &&
        astName in bodyExample
      ) {
        callArgs.push(formatTsLiteral(bodyExample[astName]));
        continue;
      }

      if (bodyExample !== undefined) {
        callArgs.push(formatTsLiteral(bodyExample));
        continue;
      }

      if (!isOptional) {
        callArgs.push(formatTsLiteral(`<${astName}>`));
      }
    }
  }

  const binding = classifySdkReturnBinding(member);
  const argsJoined = callArgs.join(', ');
  const callLine = `${binding}await api.${methodName}(${argsJoined});`;
  const source = [
    "import Api from '@meticulous-home/espresso-api';",
    '',
    "const api = new Api(undefined, 'http://meticulous.local');",
    callLine
  ].join('\n');

  return [
    {
      lang: 'typescript',
      label: 'TypeScript SDK (@meticulous-home/espresso-api)',
      source
    }
  ];
}

function buildAsyncSocketSnippet(ev) {
  const callbackMap = {
    status: 'onStatus',
    communication: 'onCommunication',
    actuators: 'onActuators'
  };
  if (ev.action === 'receive' && callbackMap[ev.event]) {
    const cbName = callbackMap[ev.event];
    return [
      '```ts',
      "import Api from '@meticulous-home/espresso-api';",
      '',
      'const api = new Api(',
      '  {',
      `    ${cbName}: (data) => {`,
      '      console.log(data);',
      '    }',
      '  },',
      "  'http://meticulous.local'",
      ');',
      'api.connectToSocket();',
      '```'
    ].join('\n');
  }

  if (ev.action === 'receive') {
    return [
      '```ts',
      'import Api, {',
      '  ClientToServerEvents,',
      '  ServerToClientEvents',
      "} from '@meticulous-home/espresso-api';",
      "import { Socket } from 'socket.io-client';",
      '',
      "const api = new Api(undefined, 'http://meticulous.local');",
      'api.connectToSocket();',
      '',
      'const socket = api.getSocket() as Socket<',
      '  ServerToClientEvents,',
      '  ClientToServerEvents',
      '>;',
      `socket.on(${formatTsLiteral(ev.event)}, (data) => {`,
      '  console.log(data);',
      '});',
      '```'
    ].join('\n');
  }

  const samplePayload =
    ev.example !== undefined ? formatTsLiteral(ev.example) : "'<payload>'";
  return [
    '```ts',
    'import Api, {',
    '  ClientToServerEvents,',
    '  ServerToClientEvents',
    "} from '@meticulous-home/espresso-api';",
    "import { Socket } from 'socket.io-client';",
    '',
    "const api = new Api(undefined, 'http://meticulous.local');",
    'api.connectToSocket();',
    '',
    'const socket = api.getSocket() as Socket<',
    '  ServerToClientEvents,',
    '  ClientToServerEvents',
    '>;',
    `socket.emit(${formatTsLiteral(ev.event)}, ${samplePayload});`,
    '```'
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 6. Assemble OpenAPI 3.1 & AsyncAPI 3.0 Documents
// ---------------------------------------------------------------------------

function collectTransitiveSchemaNames(rootObj, seedNames = []) {
  const visited = new Set();
  const queue = [...seedNames];

  const scanRefs = (val) => {
    if (!val || typeof val !== 'object') return;
    if (Array.isArray(val)) {
      val.forEach(scanRefs);
      return;
    }
    if (
      typeof val.$ref === 'string' &&
      val.$ref.startsWith('#/components/schemas/')
    ) {
      const name = val.$ref.slice('#/components/schemas/'.length);
      if (!visited.has(name)) {
        queue.push(name);
      }
    }
    Object.values(val).forEach(scanRefs);
  };

  scanRefs(rootObj);

  while (queue.length > 0) {
    const name = queue.shift();
    if (visited.has(name)) continue;
    const schema = builtSchemas.get(name);
    if (!schema) {
      throw new Error(`Missing schema definition for ${name}`);
    }
    visited.add(name);
    scanRefs(schema);
  }

  return [...visited].sort((a, b) => a.localeCompare(b));
}

function buildOpenApiDocument() {
  const activeOps = [
    ...OPERATIONS.filter((op) =>
      (op.sdkMethods || []).every((m) => ACTUAL_API_METHODS.has(m))
    ),
    ...AUTO_OPERATIONS
  ];
  const hasBearerAuth = ACTUAL_API_METHODS.has('setToken');
  const activeTagNames = new Set(activeOps.map((op) => op.tag));

  const paths = {};
  for (const op of activeOps) {
    if (!paths[op.path]) paths[op.path] = {};
    const badges = buildOperationBadges(op);
    const codeSamples = buildSdkCodeSamples(op);
    const description = formatEndpointDescription(op);
    const operationObj = {
      tags: [op.tag],
      operationId: op.operationId,
      summary: op.summary,
      ...(description ? { description } : {}),
      ...(op.parameters ? { parameters: op.parameters } : {}),
      ...(op.requestBody ? { requestBody: op.requestBody } : {}),
      ...(hasBearerAuth && op.security !== undefined
        ? { security: op.security }
        : {}),
      ...(badges.length > 0 ? { 'x-badges': badges } : {}),
      ...(codeSamples.length > 0 ? { 'x-codeSamples': codeSamples } : {}),
      ...(op.danger ? { 'x-meticulous-danger': op.danger } : {}),
      ...(op.localOnly ? { 'x-meticulous-local-only': true } : {}),
      ...(op.deprecated ? { deprecated: true } : {}),
      responses: op.responses
    };
    paths[op.path][op.method] = operationObj;
  }

  const seedErrorSchemas = [
    'ReportErrorCode',
    'UnlockErrorCode',
    'AuthErrorCode'
  ].filter((name) => builtSchemas.has(name));
  const schemaNames = collectTransitiveSchemaNames(paths, seedErrorSchemas);
  const schemas = {};
  for (const name of schemaNames) {
    schemas[name] = builtSchemas.get(name);
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Meticulous Espresso Machine HTTP API',
      version: pkg.version,
      summary:
        'HTTP API of meticulous-backend, generated from @meticulous-home/espresso-api.',
      description: [
        '> **Use the API with care**',
        '> These endpoints act on the machine directly, with none of the safeguards of the Dial or the mobile app. Depending on the endpoint, a request can move the piston, turn on the heater, change settings, delete profiles or shot history, or flash firmware. Requests run as soon as you send them.',
        '',
        '### Network & access model',
        '- **Machine proxy (`port 80` / `443`):** `meticulous-backend` listens on `127.0.0.1:8080`; LAN clients normally reach it through the machine nginx on port `80` (or `443` with a self-signed certificate), which proxies `/api` and `/socket.io` and sets `X-Real-IP`.',
        '- **Local only routes:** Endpoints badged **Local only** reject non-loopback `X-Real-IP` headers with `403`, so they only succeed from software running on the machine itself (such as the Dial) or over an SSH tunnel to `127.0.0.1:8080`.',
        '- **Device authorization:** When `require_authorization` is enabled in settings, protected `/api/v1/*` routes require `Authorization: Bearer <token>` obtained via the **Auth** pairing endpoints (otherwise answering `401` with `data.code = "UNAUTHORIZED"`).'
      ].join('\n'),
      license: {
        name: 'GPL-3.0-only',
        url: 'https://www.gnu.org/licenses/gpl-3.0.html'
      },
      'x-scalar-sdk-installation': [
        {
          lang: 'TypeScript',
          label: 'TypeScript SDK',
          description:
            'Official TypeScript / JavaScript client for HTTP and Socket.IO:',
          source: 'npm install @meticulous-home/espresso-api'
        }
      ]
    },
    servers: [
      {
        url: '{protocol}://{host}',
        description: 'Meticulous machine on your local network (via nginx)',
        variables: {
          protocol: {
            default: 'http',
            enum: ['http', 'https']
          },
          host: {
            default: 'meticulous.local',
            description:
              'Machine hostname or LAN IP (e.g. `meticulous.local`, `10.10.0.42`, or `localhost:8080` for local/SSH-tunneled backend)'
          }
        }
      },
      {
        url: 'http://localhost:8080',
        description: 'Direct backend / local emulation (`127.0.0.1:8080`)'
      }
    ],
    ...(hasBearerAuth ? { security: [{ bearerAuth: [] }, {}] } : {}),
    tags: OPENAPI_TAGS.filter((t) => activeTagNames.has(t.name)),
    paths,
    components: {
      ...(hasBearerAuth
        ? {
            securitySchemes: {
              bearerAuth: {
                type: 'http',
                scheme: 'bearer',
                description:
                  'Optional device token minted by `POST /api/v1/auth/token`. Required only when `require_authorization` is enabled on the machine.'
              }
            }
          }
        : {}),
      schemas
    }
  };
}

function buildAsyncApiDocument() {
  const channels = {};
  const operations = {};
  const componentMessages = {};

  const activeSocketList = [
    ...SOCKET_EVENTS.filter((ev) =>
      ACTIVE_SOCKET_EVENTS.get(ev.action)?.has(ev.event)
    ),
    ...AUTO_SOCKET_EVENTS
  ];

  for (const ev of activeSocketList) {
    componentMessages[ev.messageName] = {
      name: ev.event,
      title: ev.title,
      summary: ev.summary,
      contentType: 'application/json',
      payload: ev.payload,
      ...(ev.example !== undefined
        ? {
            examples: [
              {
                name: `${ev.messageName}Example`,
                payload: ev.example
              }
            ]
          }
        : {})
    };

    const opDescription = [ev.description, buildAsyncSocketSnippet(ev)]
      .filter(Boolean)
      .join('\n\n');

    if (!channels[ev.channelId]) {
      channels[ev.channelId] = {
        address: ev.event,
        title: `Channel: ${ev.event}`,
        summary: ev.summary,
        description: `Socket.IO event channel \`${ev.event}\` on \`/socket.io\`.`,
        tags: [{ name: ev.tag }],
        messages: {}
      };
    }
    channels[ev.channelId].messages[ev.messageName] = {
      $ref: `#/components/messages/${ev.messageName}`
    };

    operations[ev.operationId] = {
      action: ev.action,
      channel: { $ref: `#/channels/${ev.channelId}` },
      title: ev.title,
      summary: ev.summary,
      description: opDescription,
      tags: [{ name: ev.tag }],
      messages: [
        {
          $ref: `#/channels/${ev.channelId}/messages/${ev.messageName}`
        }
      ]
    };
  }

  const schemaNames = collectTransitiveSchemaNames(componentMessages, [
    'Temperatures',
    'NotificationItem',
    'AcknowledgeNotificationRequest'
  ]);
  const schemas = {};
  for (const name of schemaNames) {
    schemas[name] = builtSchemas.get(name);
  }

  return {
    asyncapi: '3.0.0',
    info: {
      title: 'Meticulous Espresso Machine Realtime API (Socket.IO)',
      version: pkg.version,
      summary:
        'Socket.IO realtime event contract of meticulous-backend, generated from @meticulous-home/espresso-api.',
      description: [
        'Realtime Socket.IO v4 interface served at `/socket.io/` on the machine (`io("http://<machine-ip>")`).',
        '',
        '### Direction convention',
        '- **`RECEIVE` operations (`ServerToClientEvents`):** Events emitted by the machine that your client subscribes to with `socket.on(event, handler)`.',
        '- **`SEND` operations (`ClientToServerEvents`):** Events your client sends to the machine with `socket.emit(event, payload)`.',
        '',
        '### Device authorization handshake',
        'When `require_authorization` is enabled on the machine, pass your bearer token in the Socket.IO handshake `auth` payload: `io(serverURL, { auth: { token } })`.'
      ].join('\n'),
      license: {
        name: 'GPL-3.0-only',
        url: 'https://www.gnu.org/licenses/gpl-3.0.html'
      },
      tags: ASYNCAPI_TAGS
    },
    defaultContentType: 'application/json',
    servers: {
      machineLan: {
        host: '{host}',
        pathname: '/socket.io',
        protocol: 'ws',
        description:
          'Socket.IO v4 endpoint proxied by nginx on the machine (HTTP polling upgrade to WebSocket).',
        variables: {
          host: {
            default: 'meticulous.local',
            description: 'Machine hostname or LAN IP (e.g. `10.10.0.42`).'
          }
        }
      },
      localBackend: {
        host: 'localhost:8080',
        pathname: '/socket.io',
        protocol: 'ws',
        description:
          'Direct local / emulated `meticulous-backend` Socket.IO server.'
      }
    },
    channels,
    operations,
    components: {
      messages: componentMessages,
      schemas
    }
  };
}

const openApiDoc = buildOpenApiDocument();
const asyncApiDoc = buildAsyncApiDocument();

for (const outDir of CLI_OUT_DIRS) {
  fs.mkdirSync(outDir, { recursive: true });
  const openApiPath = path.join(outDir, 'openapi.json');
  const asyncApiPath = path.join(outDir, 'asyncapi.json');
  fs.writeFileSync(openApiPath, JSON.stringify(openApiDoc, null, 2) + '\n');
  fs.writeFileSync(asyncApiPath, JSON.stringify(asyncApiDoc, null, 2) + '\n');
  console.log(
    `Generated ${path.relative(process.cwd(), openApiPath)} (${Object.keys(openApiDoc.paths).length} paths, ${Object.keys(openApiDoc.components.schemas).length} schemas)`
  );
  console.log(
    `Generated ${path.relative(process.cwd(), asyncApiPath)} (${Object.keys(asyncApiDoc.channels).length} channels, ${Object.keys(asyncApiDoc.operations).length} operations, ${Object.keys(asyncApiDoc.components.schemas).length} schemas)`
  );
}
