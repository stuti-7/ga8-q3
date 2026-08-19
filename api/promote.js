'use strict';

const { promote, badInput } = require('../lib/promote');

module.exports = (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      res.status(400).json({ error: 'INVALID_INPUT' });
      return;
    }
  }

  if (badInput(body)) {
    res.status(400).json({ error: 'INVALID_INPUT' });
    return;
  }

  try {
    const result = promote(body);
    res.status(200).json(result);
  } catch (err) {
    res.status(400).json({ error: 'INVALID_INPUT' });
  }
};
