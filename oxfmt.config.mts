import config from '@iobroker/ox-config/oxfmt.config.mjs';

export default {
    ...config,
    ignorePatterns: [
        ...config.ignorePatterns,
        '.vscode/',
        'build/',
        '**/*.test.js',
        'test/**/*.js',
        '*.config.mts',
        'admin/words.js',
        'admin/admin.d.ts',
        '**/adapter-config.d.ts',
    ],
    printWidth: 80,
    tabWidth: 2,
    singleQuote: false,
    arrowParens: 'always',
    singleAttributePerLine: false,
};
