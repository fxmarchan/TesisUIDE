const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'change-me-for-production';

function unauthorized(res, msg = 'No autenticado') {
  return res.status(401).json({ error: msg, code: 'UNAUTHENTICATED' });
}

function forbidden(res, msg = 'No autorizado') {
  return res.status(403).json({ error: msg, code: 'FORBIDDEN' });
}

function authenticateJWT(req, res, next) {
  const auth = req.headers.authorization || '';
  const parts = auth.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return unauthorized(res);
  const token = parts[1];
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload;
    next();
  } catch (err) {
    return unauthorized(res, 'Token inválido');
  }
}

function roleGuard(allowedRoles) {
  return (req, res, next) => {
    const role = (req.user && req.user.role) || null;
    if (!role) return unauthorized(res);
    if (!allowedRoles.includes(role)) return forbidden(res);
    return next();
  };
}

module.exports = { authenticateJWT, roleGuard };
