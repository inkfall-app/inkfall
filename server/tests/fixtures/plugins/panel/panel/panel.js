document.querySelector('#insert').addEventListener('click', () => {
  parent.postMessage({ type: 'workbench:insertDraft', protocol: 1, text: '请整理这份笔记。' }, '*');
});
