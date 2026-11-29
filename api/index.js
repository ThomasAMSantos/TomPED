require('dotenv').config();
const { createApp } = require('../src/server/app');

const app = createApp();

module.exports = app;
