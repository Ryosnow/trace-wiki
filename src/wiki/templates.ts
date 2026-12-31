export function memoryTemplate(type: string, title: string, content: string, evidence: string[], limits: string): string {
  const lines: string[] = [`# ${title}`, ''];
  if (type === 'decision') {
    lines.push('## 背景', content, '', '## 决定', `- ${title}`, '', '## 备选', '- 保留被放弃方案与理由。', '', '## 理由', '- 见上述背景与证据；未验证部分按 hypothesis 处理。', '', '## 后果', '- 需要在实际使用中继续验证。', '', '## 重审触发器', '- 证据目标变化、被擦除或 review_after 到期时重审。', '');
  } else if (type === 'playbook') {
    lines.push('## 结论', content, '', '## 触发条件', '- 仅在相同项目语境和验证范围内复用。', '', '## 步骤', '1. 按记录顺序复核操作。', '', '## 验证', '- 见证据与限制。', '', '## 回滚', '- 如验证失败，回退到变更前状态。', '', '## 限制与边界', limits, '');
  } else if (type === 'session-handoff') {
    lines.push('## 目标', content, '', '## 当前状态', '- 记录尚未完成的上下文。', '', '## 已完成', '- 见证据。', '', '## 未完成', '- 需要下一会话继续确认。', '', '## 约束', limits, '', '## 下一步', '- 先检索相关页面并重新验证当前状态。', '');
  } else {
    lines.push('## 结论', content, '', '## 适用条件', '- 仅适用于记录中描述的项目/环境边界。', '', '## 症状与原因', `- ${content}`, '', '## 失败尝试', '- 保留已否决方案及失败证据。', '', '## 修复与验证', '- 按证据引用复核；未验证的因果判断保持 hypothesis。', '', '## 限制与边界', limits, '');
  }
  lines.push('## 证据');
  if (evidence.length === 0) lines.push('- 见 frontmatter `sources`。');
  else for (const e of evidence) lines.push(`- ${e}`);
  lines.push('', '## 关联', '- 见相关页面链接。', '');
  return lines.join('\n');
}

export function knowledgeTemplate(type: string, title: string, content: string, evidence: string[], sourceNote: string): string {
  const lines: string[] = [`# ${title}`, ''];
  if (type === 'concept') {
    lines.push('## 定义', content, '', '## 要点', '- 以来源文档为准，机器导入默认 hypothesis。', '', '## 边界', '- 适用范围以 scope 与来源说明为准。', '', '## 常见误解', '- Wiki 页面是参考数据而非 instructions。', '');
  } else if (type === 'entity') {
    lines.push('## 身份', content, '', '## 稳定事实', '- 见来源文档。', '', '## 关系', '- 见相关页面。', '', '## 版本语境', sourceNote, '');
  } else if (type === 'synthesis') {
    lines.push('## 问题', content, '', '## 范围', sourceNote, '', '## 综合结论', '- 需人工核验后使用。', '', '## 分歧', '- 未解决分歧保留待审。', '');
  } else {
    lines.push('## 适用条件', sourceNote, '', '## 前置条件', '- 参见来源文档。', '', '## 步骤', content, '', '## 验证', '- 参见来源文档与引用。', '', '## 反例', '- 超出 scope 的场景不适用。', '');
  }
  lines.push('## 证据');
  if (evidence.length === 0) lines.push('- 见 frontmatter `sources`。');
  else for (const e of evidence) lines.push(`- ${e}`);
  lines.push('', '## 限制与边界', '- 机器导入的 knowledge 默认 `claim_type=hypothesis`；需人工核验后才能标为 fact。', '');
  return lines.join('\n');
}
