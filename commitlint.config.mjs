export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // 允许 commit body 出现较长行（例如包含命令、路径或较长说明），不再因行长拦截提交。
    'body-max-line-length': [0],
  },
};
