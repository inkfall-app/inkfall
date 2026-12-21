// pdfjs 只在 Node 分支用 import.meta.url（建 canvas 时 createRequire），浏览器里走不到。
// 不替换的话，打包器会把它换成本机项目文件的绝对路径写进产物；这里换成一个不含路径的占位地址。
module.exports = function hideImportMeta(source) {
  return source.replaceAll('import.meta.url', '"file:///"');
};
