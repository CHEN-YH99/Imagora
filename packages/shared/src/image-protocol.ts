export type ImageProtocolValue =
  | string
  | number
  | boolean
  | null
  | ImageProtocolValue[]
  | { [key: string]: ImageProtocolValue };
export type ImageRequestField =
  | "model"
  | "prompt"
  | "n"
  | "size"
  | "aspect_ratio"
  | "quality"
  | "output_format"
  | "response_format";

/** 无凭据、无脚本的线路协议；保存到任务快照，运行中不随后台配置变化。 */
export interface ImageChannelProtocol {
  version: 1;
  generationPath?: string;
  editPath?: string;
  modelsPath?: string;
  requestEncoding?: "json" | "form";
  responseFormat?: "b64_json" | "url";
  requestFields?: Partial<Record<ImageRequestField, string | null>>;
  extraBody?: Record<string, ImageProtocolValue>;
  result?: { path: string; format: "url" | "b64_json"; mimeTypePath?: string };
  polling?: {
    path: string;
    taskIdPath: string;
    statusPath: string;
    pendingStatuses: string[];
    successStatuses: string[];
    failureStatuses: string[];
    intervalMs?: number;
    timeoutMs?: number;
    errorMessagePath?: string;
  };
}

const requestFields = new Set([
  "model",
  "prompt",
  "n",
  "size",
  "aspect_ratio",
  "quality",
  "output_format",
  "response_format"
]);
const forbiddenKeys = new Set(["__proto__", "prototype", "constructor"]);
const credentialKey = /^(?:api[-_]?key|authorization|password|secret|token|access[-_]?token|cookie)$/i;

function record(value: unknown, allowed?: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("接口配置必须是 JSON 对象。");
  const result = value as Record<string, unknown>;
  for (const key of Object.keys(result)) {
    if (forbiddenKeys.has(key) || (allowed && !allowed.includes(key))) throw new Error("接口配置包含不支持的字段。");
  }
  return result;
}

export function imageProtocolPathSegments(path: string, wildcard = true): string[] {
  if (typeof path !== "string" || path.length > 200) throw new Error("字段路径无效或过长。");
  const normalized = path.replace(/\[(\d+|\*)\]/g, ".$1");
  const parts = normalized.split(".");
  if (
    parts.length > 12 ||
    parts.some(
      (part) =>
        forbiddenKeys.has(part) || !/^(?:[A-Za-z_][A-Za-z0-9_-]*|\d+|\*)$/.test(part) || (!wildcard && part === "*")
    )
  ) {
    throw new Error("字段路径只支持点分隔、数组下标和结果通配符。");
  }
  return parts;
}

export function validateImageEndpointPath(path: string, taskPath = false): string {
  if (
    typeof path !== "string" ||
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.length > 400 ||
    /[\\\s#]/.test(path)
  )
    throw new Error("接口路径必须是本站内的相对路径，例如 /images/generations。");
  const checked = taskPath ? path.replaceAll("{taskId}", "task-id") : path;
  for (const key of new URL("https://protocol.invalid" + checked).searchParams.keys()) {
    if (credentialKey.test(key)) throw new Error("接口路径不能包含凭据参数。");
  }
  if (
    /[{}]/.test(checked) ||
    /%/i.test(checked) ||
    checked.split(/[/?&=]/).some((part) => part === "." || part === "..")
  )
    throw new Error("接口路径包含不支持的转义或路径跳转。");
  if (taskPath && !path.includes("{taskId}")) throw new Error("任务查询路径必须包含 {taskId}。");
  return path;
}

function fieldPath(value: unknown, wildcard = true): string {
  if (typeof value !== "string") throw new Error("字段路径必须是字符串。");
  imageProtocolPathSegments(value, wildcard);
  return value;
}

function statuses(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 12 ||
    value.some((item) => typeof item !== "string" || !item || item.length > 80)
  )
    throw new Error("任务状态必须是非空的字符串数组。");
  return [...new Set(value)] as string[];
}

function integer(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum)
    throw new Error("接口轮询时间超出允许范围。");
  return value;
}

function validateJson(value: unknown, depth = 0): void {
  if (depth > 8) throw new Error("固定参数嵌套过深。");
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return;
  if (Array.isArray(value)) {
    if (value.length > 100) throw new Error("固定参数数组过长。");
    value.forEach((item) => validateJson(item, depth + 1));
    return;
  }
  for (const [key, item] of Object.entries(record(value))) {
    if (credentialKey.test(key)) throw new Error("接口配置不能保存凭据，请使用线路的 API Key 字段。");
    validateJson(item, depth + 1);
  }
}

export function parseImageChannelProtocol(value: unknown): ImageChannelProtocol | undefined {
  if (value === undefined || value === null) return undefined;
  const config = record(value, [
    "version",
    "generationPath",
    "editPath",
    "modelsPath",
    "requestEncoding",
    "responseFormat",
    "requestFields",
    "extraBody",
    "result",
    "polling"
  ]);
  if (config.version !== 1) throw new Error("接口配置 version 必须是 1。");
  const result: ImageChannelProtocol = { version: 1 };
  for (const name of ["generationPath", "editPath", "modelsPath"] as const) {
    if (config[name] !== undefined) result[name] = validateImageEndpointPath(config[name] as string);
  }
  if (config.requestEncoding !== undefined) {
    if (config.requestEncoding !== "json" && config.requestEncoding !== "form")
      throw new Error("请求编码只支持 json 或 form。");
    result.requestEncoding = config.requestEncoding;
  }
  if (config.responseFormat !== undefined) {
    if (config.responseFormat !== "url" && config.responseFormat !== "b64_json")
      throw new Error("图片返回格式只支持 url 或 b64_json。");
    result.responseFormat = config.responseFormat;
  }
  if (config.requestFields !== undefined) {
    const fields = record(config.requestFields, [...requestFields]);
    const destinations: string[] = [];
    result.requestFields = {};
    for (const [name, destination] of Object.entries(fields)) {
      if (destination === null) result.requestFields[name as ImageRequestField] = null;
      else {
        const path = fieldPath(destination, false);
        const parts = imageProtocolPathSegments(path, false);
        if (parts.some((part) => /^\d+$/.test(part) || credentialKey.test(part)))
          throw new Error("请求映射不能使用数组下标或凭据字段。");
        if (
          destinations.some(
            (previous) => previous === path || previous.startsWith(path + ".") || path.startsWith(previous + ".")
          )
        )
          throw new Error("请求字段映射发生重叠。");
        destinations.push(path);
        result.requestFields[name as ImageRequestField] = path;
      }
    }
  }
  if (config.extraBody !== undefined) {
    const fixed = record(config.extraBody);
    if (JSON.stringify(fixed).length > 16_000) throw new Error("固定参数超过大小限制。");
    validateJson(fixed);
    result.extraBody = structuredClone(fixed) as Record<string, ImageProtocolValue>;
  }
  if (config.result !== undefined) {
    const mapping = record(config.result, ["path", "format", "mimeTypePath"]);
    if (mapping.format !== "url" && mapping.format !== "b64_json") throw new Error("结果格式只支持 url 或 b64_json。");
    result.result = { path: fieldPath(mapping.path), format: mapping.format };
    if (mapping.mimeTypePath !== undefined) result.result.mimeTypePath = fieldPath(mapping.mimeTypePath, false);
  }
  if (config.polling !== undefined) {
    const poll = record(config.polling, [
      "path",
      "taskIdPath",
      "statusPath",
      "pendingStatuses",
      "successStatuses",
      "failureStatuses",
      "intervalMs",
      "timeoutMs",
      "errorMessagePath"
    ]);
    const pending = statuses(poll.pendingStatuses),
      success = statuses(poll.successStatuses),
      failure = statuses(poll.failureStatuses);
    if (new Set([...pending, ...success, ...failure]).size !== pending.length + success.length + failure.length)
      throw new Error("任务等待、成功和失败状态不能重叠。");
    result.polling = {
      path: validateImageEndpointPath(poll.path as string, true),
      taskIdPath: fieldPath(poll.taskIdPath, false),
      statusPath: fieldPath(poll.statusPath, false),
      pendingStatuses: pending,
      successStatuses: success,
      failureStatuses: failure
    };
    if (poll.intervalMs !== undefined) result.polling.intervalMs = integer(poll.intervalMs, 100, 30_000);
    if (poll.timeoutMs !== undefined) result.polling.timeoutMs = integer(poll.timeoutMs, 1000, 1_800_000);
    if (poll.errorMessagePath !== undefined) result.polling.errorMessagePath = fieldPath(poll.errorMessagePath, false);
    if (!result.result) throw new Error("异步任务必须配置最终图片结果字段。");
  }
  if (result.extraBody?.async === true && !result.polling) throw new Error("async:true 必须同时配置任务查询规则。");
  buildImageProtocolBody(
    {
      model: "model",
      prompt: "prompt",
      n: 1,
      size: "1024x1024",
      aspect_ratio: "1:1",
      quality: "medium",
      output_format: "png",
      response_format: result.responseFormat ?? "b64_json"
    },
    result
  );
  return result;
}

/** 默认 GPT Image 使用标准文件编辑接口；自定义线路必须明确声明。 */
export function resolveImageEditPath(upstreamModel: string, protocol?: ImageChannelProtocol): string | undefined {
  return (
    protocol?.editPath ?? (!protocol && /^gpt[-_]image(?:[-_]|$)/i.test(upstreamModel) ? "/images/edits" : undefined)
  );
}

export function resolveImageProtocolUrl(baseUrl: string, path: string, taskId?: string): string {
  validateImageEndpointPath(path, taskId !== undefined);
  if (taskId === "." || taskId === "..") throw new Error("任务 ID 不能是路径跳转标记。");
  const substituted = taskId === undefined ? path : path.replaceAll("{taskId}", encodeURIComponent(taskId));
  const url = new URL(baseUrl.replace(/\/$/, "") + substituted);
  if (url.origin !== new URL(baseUrl).origin || url.username || url.password)
    throw new Error("接口路径不能跨站点或包含凭据。");
  return url.toString();
}

export function readImageProtocolValues(value: unknown, path: string): unknown[] {
  return imageProtocolPathSegments(path).reduce<unknown[]>(
    (current, part) =>
      current.flatMap((item) => {
        if (part === "*") return Array.isArray(item) ? item : [];
        if (!item || typeof item !== "object" || !Object.prototype.hasOwnProperty.call(item, part)) return [];
        return [(item as Record<string, unknown>)[part]];
      }),
    [value]
  );
}

export function buildImageProtocolBody(
  values: Record<string, unknown>,
  protocol?: ImageChannelProtocol
): Record<string, unknown> {
  const body = structuredClone(protocol?.extraBody ?? {}) as Record<string, unknown>;
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const path = protocol?.requestFields?.[name as ImageRequestField];
    if (path === null) continue;
    const parts = imageProtocolPathSegments(path ?? name, false);
    let target = body;
    for (const part of parts.slice(0, -1)) {
      if (target[part] === undefined) target[part] = {};
      if (!target[part] || typeof target[part] !== "object" || Array.isArray(target[part]))
        throw new Error("固定参数与请求字段映射冲突。");
      target = target[part] as Record<string, unknown>;
    }
    const key = parts[parts.length - 1];
    if (Object.prototype.hasOwnProperty.call(target, key))
      throw new Error("固定参数不能覆盖模型、提示词或其他动态请求字段。");
    target[key] = value;
  }
  return body;
}
