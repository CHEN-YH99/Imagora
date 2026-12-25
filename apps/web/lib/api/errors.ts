const apiErrorCodeMap: Record<string, string> = {
  DEEPPROMPT_ACCOUNT_NOT_LINKED: "请先在 DeepPrompt 使用 Imagora 登录并完成账号绑定，再回来重试。",
  DEEPPROMPT_FORBIDDEN: "此提示词不可直接存入，请选择自己的提示词或向公开提示词投稿。",
  DEEPPROMPT_UNAVAILABLE: "DeepPrompt 暂时无法完成归档，请稍后重试。",
  DEEPPROMPT_IMAGE_UNAVAILABLE: "无法读取生成图片，请稍后重试。",
  CONVERSATION_BUSY: "本会话还有图片正在生成，请等待本轮完成。",
  CONVERSATION_ARCHIVED: "该会话已归档，请先恢复会话后继续创作。",
  CONFLICT: "账号信息无法完成注册，请检查邮箱或直接登录。",
  CAPTCHA_INVALID: "图片验证已失效或输入错误，请刷新后重试。",
  CAPTCHA_REQUIRED: "请先完成图片验证。",
  CAPTCHA_UNAVAILABLE: "人机验证服务暂时不可用，请稍后重试。",
  CAPTCHA_DISABLED: "图片验证已停用，请重新加载人机验证配置。",
  INVALID_INVITE_CODE: "邀请码无效、已使用或已撤销，请核对或联系管理员获取新码。",
  INVALID_CREDENTIALS: "邮箱或密码不正确。",
  CONTENT_BLOCKED: "内容未通过安全规则，请调整提示词或参考图后重试。",
  CONTENT_REVIEW_REQUIRED: "内容已提交人工复核，暂时无法生成。如认为是误判，可在下方发起申诉。",
  FEATURE_DISABLED: "该功能当前暂不可用，请稍后再试。",
  EMAIL_NOT_VERIFIED: "请先验证邮箱，再上传或使用参考图。",
  GENERATION_CHANGED: "生成内容或审核规则已更新，请重新提交生成。",
  FORBIDDEN: "当前账号没有权限执行此操作。",
  INSUFFICIENT_CREDITS: "积分余额不足，请充值后再提交生成。",
  INTERNAL_ERROR: "服务暂时异常，请稍后重试。",
  INVALID_CURRENT_PASSWORD: "当前密码不正确，请重新输入。",
  INVALID_RESET_TOKEN: "重置链接无效或已过期，请重新申请。",
  INVALID_VERIFY_TOKEN: "验证链接无效或已过期，请重新申请验证邮件。",
  NOT_FOUND: "请求的资源不存在或已被移除。",
  ORDER_NOT_PAYABLE: "该订单当前不可支付，请重新创建订单。",
  PLAN_UNAVAILABLE: "该套餐当前不可购买，请选择其他套餐。",
  RATE_LIMITED: "操作过于频繁，请稍后再试。",
  RATE_LIMIT_UNAVAILABLE: "服务限流组件暂时不可用，请稍后再试。",
  TASK_NOT_RETRYABLE: "只有失败或被拦截的任务可以重新生成。",
  UPLOAD_QUOTA_EXCEEDED: "参考图数量或总容量已达到账号上限，请删除过期图片后再试。",
  UNAUTHORIZED: "登录已失效，请重新登录。",
  VALIDATION_ERROR: "提交内容格式不正确，请检查后重试。"
};

const apiErrorMessageMap: Record<string, string> = {
  "Admin cannot change own status here": "不能在此处修改当前管理员账号状态。",
  "Cannot remove the last active administrator": "不能移除最后一个启用中的管理员账号。",
  "Credit balance is not enough": "积分余额不足，请充值后再提交生成。",
  "Email is already registered": "该邮箱已注册，请直接登录或更换邮箱。",
  "Unable to create account with these credentials": "账号信息无法完成注册，请检查邮箱或直接登录。",
  "Invalid email or password": "邮箱或密码不正确。",
  "Invalid request payload": "提交内容格式不正确，请检查后重试。",
  "Only failed or blocked tasks can be retried": "只有失败或被拦截的任务可以重新生成。",
  "Order is not payable": "该订单当前不可支付，请重新创建订单。",
  "Payment provider does not match order": "支付渠道与订单不匹配，请重新创建订单。",
  "Payment provider is not enabled": "当前支付渠道未启用。",
  "Plan is not available": "该套餐当前不可购买，请选择其他套餐。",
  "Prompt requires manual safety review": "内容需要人工复核，暂时无法提交生成；如有误判请联系管理员申诉。",
  "Reference image requires manual safety review": "参考图需要人工复核，暂时无法使用；如有误判请联系管理员申诉。",
  "Prompt was blocked by safety rules": "提示词未通过安全规则，请调整后重试。",
  "Reference image content is empty": "参考图内容为空，请重新上传。",
  "Reference image content is not valid base64": "参考图内容无法识别，请重新上传。",
  "Reference image has expired": "参考图已过期，请重新上传或移除后重试。",
  "Reference image is too large": "参考图超过大小限制，请压缩后重新上传。",
  "Reference image signature is not supported": "参考图格式无法识别，请上传 JPG、PNG 或 WebP 图片。",
  "Reference image MIME does not match file signature": "参考图格式与文件内容不一致，请重新导出后上传。",
  "Reference image dimensions could not be read": "无法读取参考图尺寸，请更换图片。",
  "Reference image dimensions are not allowed": "参考图尺寸超出限制，请缩小图片后上传。",
  "Reference image was blocked by safety rules": "参考图未通过安全规则，请更换图片后重试。",
  "Request failed": "请求失败，请稍后重试。",
  "Too many requests, please retry later": "操作过于频繁，请稍后再试。",
  "User is not active": "账号当前不可用，请联系管理员。"
};

// 仅显示服务端定义的固定验证文案，不能透传上游响应或拼接了凭据的异常消息。
const publicValidationMessages = new Set([
  "当前模型或线路尚未配置图生图接口，请选择支持图生图的线路和模型。",
  "此图片暂不能作为参考图，请上传 JPG、PNG 或 WebP 图片。",
  "无法读取原图，图片可能已失效或超过上传大小限制。",
  "当前上下文过长，请清除引用并输入完整描述，或新建对话。",
  "引用的生成记录不属于当前会话。",
  "旧记录不属于当前会话。",
  "页面会话已变化，请重新填写 API Key。",
  "临时会话已关闭，请重新填写 API Key。",
  "线路名与环境配置冲突，请调整环境中的线路名称。",
  "Base URL 无效。",
  "Base URL 格式无效，请填写不含账号、密码、查询参数或片段的 HTTPS API 地址。",
  "Base URL 或线路配置无效，请填写不含账号、密码、查询参数或片段的 HTTPS API 地址。",
  "Base URL 必须指向可公开访问的 HTTPS API；仅本地开发可使用 localhost。",
  "生产服务尚未配置共享凭据加密密钥，暂时无法启用。",
  "无法发现生图模型，临时 Key 已清除。请检查 Base URL、API Key，以及 /models 返回的模型能力信息。",
  "模型目录鉴权失败：API Key 已过期，请在服务商后台更换有效 Key。",
  "模型目录鉴权失败：API Key 无效，请检查后重新填写。",
  "模型目录鉴权失败：API Key 无权访问，请检查服务商权限。",
  "模型目录接口不存在，请检查 Base URL 是否包含正确的 API 路径。",
  "模型目录同步失败或超时，保留上次成功结果",
  "模型目录返回非 JSON 内容（可能处于维护中）",
  "无法发现生图模型。请检查 Base URL、API Key 和模型目录接口；如果服务商不提供 /models，请填写手动模型 ID。"
]);

export class ApiRequestError extends Error {
  constructor(
    public readonly code: string | undefined,
    public readonly apiMessage: string | undefined,
    public readonly status: number,
    public readonly details?: unknown
  ) {
    super(formatApiErrorMessage(code, apiMessage, status, details));
    this.name = "ApiRequestError";
  }
}

export function formatApiErrorMessage(
  code: string | undefined,
  message: string | undefined,
  status?: number,
  details?: unknown
): string {
  if (code === "UPSTREAM_ERROR") {
    if (message === "无法连接 DeepPrompt 服务，请确认其 API 已启动。") return message;
    if (message && /^DeepPrompt 返回 HTTP \d{3}。请查看 DeepPrompt API 日志。$/.test(message)) return message;
  }
  if (code === "VALIDATION_ERROR") {
    const validationMessage = formatFieldValidationError(details);
    if (validationMessage) return validationMessage;
    if (message && apiErrorMessageMap[message]) return apiErrorMessageMap[message];
    if (message && (publicValidationMessages.has(message) || /^模型目录 HTTP [45]\d{2}$/.test(message))) {
      return message;
    }
  }
  if (code && apiErrorCodeMap[code]) {
    return apiErrorCodeMap[code];
  }
  if (message && apiErrorMessageMap[message]) {
    return apiErrorMessageMap[message];
  }
  return status ? `请求失败，请稍后重试。（${status}）` : "请求失败，请稍后重试。";
}

function formatFieldValidationError(details: unknown): string | null {
  if (!details || typeof details !== "object" || !("fieldErrors" in details)) return null;
  const fieldErrors = details.fieldErrors;
  if (!fieldErrors || typeof fieldErrors !== "object") return null;
  if (
    "protocol" in fieldErrors &&
    Array.isArray(fieldErrors.protocol) &&
    fieldErrors.protocol.includes("接口配置包含不支持的字段。")
  ) {
    return "当前服务不支持部分接口配置字段，请核对高级配置或联系管理员更新服务。";
  }
  const fieldLabels = { prompt: "提示词", negativePrompt: "负向提示词" };
  for (const [field, label] of Object.entries(fieldLabels)) {
    const errors = (fieldErrors as Record<string, unknown>)[field];
    if (!Array.isArray(errors)) continue;
    for (const error of errors) {
      if (typeof error !== "string") continue;
      const maximum = /^String must contain at most (\d{1,6}) character\(s\)$/.exec(error);
      if (maximum) return `${label}最多支持 ${maximum[1]} 个字符，请精简后重试。`;
    }
  }
  return null;
}
