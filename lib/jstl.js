'use strict';

const CORE = {
  'c:if': { desc: '条件判断，test 为 true 时输出标签体。', attrs: { test: '条件表达式', var: '保存条件的变量名（JSTL 1.2）', scope: '变量作用域' } },
  'c:choose': { desc: '多分支选择，配合 c:when / c:otherwise 使用。', attrs: {} },
  'c:when': { desc: 'c:choose 的一个分支，test 为 true 时输出标签体。', attrs: { test: '条件表达式' } },
  'c:otherwise': { desc: 'c:choose 的默认分支。', attrs: {} },
  'c:forEach': { desc: '遍历集合、数组、Map 或数字区间。', attrs: { items: '要遍历的集合/数组/Map', var: '当前元素变量名', varStatus: '循环状态变量名', begin: '起始索引', end: '结束索引', step: '步长' } },
  'c:forTokens': { desc: '按分隔符遍历字符串。', attrs: { items: '要拆分的字符串', delims: '分隔符', var: '当前片段变量名', varStatus: '循环状态变量名' } },
  'c:set': { desc: '设置变量或对象属性。', attrs: { var: '变量名', value: '值', scope: '作用域（page/request/session/application）', target: '目标对象', property: '目标属性' } },
  'c:remove': { desc: '删除指定作用域中的变量。', attrs: { var: '变量名', scope: '作用域' } },
  'c:catch': { desc: '捕获标签体抛出的异常。', attrs: { var: '保存异常对象的变量名' } },
  'c:out': { desc: '输出表达式结果，可做 XML 转义。', attrs: { value: '要输出的值', default: '值为空时的默认值', escapeXml: '是否转义 XML 字符，默认 true' } },
  'c:url': { desc: '构造带上下文路径和参数的 URL。', attrs: { value: 'URL', var: '保存结果的变量名', scope: '变量作用域', context: '上下文路径' } },
  'c:redirect': { desc: '重定向到指定 URL。', attrs: { url: '目标 URL', context: '上下文路径' } },
  'c:import': { desc: '引入外部资源内容。', attrs: { url: '资源 URL', var: '保存内容的变量名', scope: '变量作用域', charEncoding: '字符编码' } },
  'c:param': { desc: '为 c:url / c:redirect / c:import 添加参数。', attrs: { name: '参数名', value: '参数值' } }
};

const FMT = {
  'fmt:formatDate': { desc: '格式化日期/时间。', attrs: { value: 'Date 对象', pattern: '格式模式', type: 'date/time/both', dateStyle: '日期风格', timeStyle: '时间风格', var: '保存结果的变量名', scope: '变量作用域' } },
  'fmt:formatNumber': { desc: '格式化数字。', attrs: { value: '数字', pattern: '格式模式', type: 'number/currency/percent', var: '保存结果的变量名', scope: '变量作用域' } },
  'fmt:message': { desc: '输出国际化消息。', attrs: { key: '消息 key', bundle: '资源包', var: '保存结果的变量名', scope: '变量作用域' } },
  'fmt:bundle': { desc: '为标签体设置资源包。', attrs: { basename: '资源包基名', prefix: 'key 前缀' } },
  'fmt:setBundle': { desc: '设置资源包变量。', attrs: { basename: '资源包基名', var: '变量名', scope: '作用域' } },
  'fmt:setLocale': { desc: '设置当前 Locale。', attrs: { value: 'Locale 或语言代码', variant: '变体', scope: '作用域' } },
  'fmt:setTimeZone': { desc: '设置当前时区。', attrs: { value: '时区', var: '变量名', scope: '作用域' } },
  'fmt:timeZone': { desc: '为标签体设置时区。', attrs: { value: '时区' } },
  'fmt:requestEncoding': { desc: '设置请求字符编码。', attrs: { value: '编码' } },
  'fmt:param': { desc: '为 fmt:message 添加参数。', attrs: { value: '参数值' } }
};

const JSP = {
  'jsp:include': { desc: '运行时包含另一个 JSP/资源的输出。', attrs: { page: '被包含资源的路径', flush: '是否先刷新输出' } },
  'jsp:forward': { desc: '把请求转发到另一个 JSP/资源。', attrs: { page: '目标路径' } },
  'jsp:param': { desc: '向 include/forward 传递参数。', attrs: { name: '参数名', value: '参数值' } },
  'jsp:useBean': { desc: '查找或创建 JavaBean，并绑定到指定 id。', attrs: { id: '变量名', class: 'JavaBean 全限定类名', type: '变量声明类型', scope: '作用域（page/request/session/application）' } },
  'jsp:setProperty': { desc: '设置 JavaBean 属性。', attrs: { name: 'JavaBean 变量名', property: '属性名，* 表示按请求参数全部设置', value: '属性值', param: '请求参数名' } },
  'jsp:getProperty': { desc: '读取 JavaBean 属性并输出。', attrs: { name: 'JavaBean 变量名', property: '属性名' } },
  'jsp:attribute': { desc: '定义标签属性值（可包含标签体）。', attrs: { name: '属性名', trim: '是否去除首尾空白' } },
  'jsp:body': { desc: '定义标签体。', attrs: {} },
  'jsp:element': { desc: '动态生成 XML 元素。', attrs: { name: '元素名' } },
  'jsp:text': { desc: '输出纯文本。', attrs: {} },
  'jsp:output': { desc: '控制 JSP 文档输出格式。', attrs: { omitXmlDeclaration: '是否省略 XML 声明', doctypeRootElement: 'DOCTYPE 根元素' } },
  'jsp:root': { desc: 'JSP 文档（XML 语法）根元素。', attrs: { version: 'JSP 版本', xmlns: '命名空间' } },
  'jsp:doBody': { desc: '在标签文件中输出调用者标签体。', attrs: { var: '保存标签体内容的变量名', scope: '作用域' } },
  'jsp:invoke': { desc: '在标签文件中调用片段。', attrs: { fragment: '片段名', var: '保存结果的变量名', scope: '作用域' } }
};

const DIRECTIVES = {
  page: { desc: '页面指令：设置语言、编码、导入、Session 等页面级属性。', attrs: { language: '脚本语言，通常 java', pageEncoding: '页面编码', contentType: '响应 Content-Type', import: '导入 Java 类/包，逗号分隔', session: '是否创建 session', isErrorPage: '是否为错误页', errorPage: '错误跳转页', extends: '生成的 Servlet 父类', buffer: '输出缓冲区大小', autoFlush: '缓冲区满时是否自动刷新' } },
  include: { desc: '静态包含：编译期把目标文件内容并入当前 JSP。', attrs: { file: '相对于当前 JSP 的路径（以 / 开头则相对于 Web 根）' } },
  taglib: { desc: '声明标签库，绑定前缀与 URI 或 tagdir。', attrs: { prefix: '标签前缀', uri: 'TLD 的 URI', tagdir: '标签文件目录（/WEB-INF/tags/...）' } },
  tag: { desc: '标签文件指令：声明标签的显示名、标签体类型等。', attrs: { 'body-content': 'empty/tagdependent/JSP', 'display-name': '显示名', description: '描述' } },
  attribute: { desc: '标签文件指令：声明标签属性。', attrs: { name: '属性名', required: '是否必填', rtexprvalue: '是否允许运行时表达式', type: '属性类型', description: '描述', fragment: '是否为片段' } },
  variable: { desc: '标签文件指令：声明标签输出变量。', attrs: { 'name-given': '变量名', 'name-from-attribute': '变量名来源属性', 'variable-class': '变量类型', scope: '作用域' } }
};

const FUNCTIONS = {
  contains: '判断字符串是否包含子串。',
  containsIgnoreCase: '忽略大小写判断是否包含子串。',
  endsWith: '判断字符串是否以指定后缀结尾。',
  escapeXml: '转义 XML 特殊字符。',
  indexOf: '返回子串首次出现的索引。',
  join: '用分隔符连接集合/数组元素。',
  length: '返回集合、数组或字符串的长度。',
  replace: '替换字符串中的子串。',
  split: '按分隔符拆分字符串。',
  startsWith: '判断字符串是否以指定前缀开头。',
  substring: '截取子串。',
  substringAfter: '截取指定子串之后的内容。',
  substringBefore: '截取指定子串之前的内容。',
  toLowerCase: '转小写。',
  toUpperCase: '转大写。',
  trim: '去除首尾空白。'
};

function getTagDoc(name) {
  return CORE[name] || FMT[name] || JSP[name] || null;
}

function getAttrDoc(tagName, attrName) {
  const d = getTagDoc(tagName);
  return d && d.attrs ? d.attrs[attrName] || null : null;
}

function getDirectiveDoc(name) { return DIRECTIVES[name] || null; }

function getFunctionDoc(name) {
  return FUNCTIONS[name] ? { desc: FUNCTIONS[name], className: 'org.apache.taglibs.standard.functions.Functions' } : null;
}

function jstlTagsForPrefix(prefix) {
  if (prefix === 'c') return Object.keys(CORE);
  if (prefix === 'fmt') return Object.keys(FMT);
  if (prefix === 'jsp') return Object.keys(JSP);
  return [];
}

module.exports = { getTagDoc, getAttrDoc, getDirectiveDoc, getFunctionDoc, jstlTagsForPrefix, CORE, FMT, JSP, DIRECTIVES, FUNCTIONS };
