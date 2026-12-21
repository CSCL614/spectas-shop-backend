import { Router } from 'express';
import { login, me, changePassword, logout, heartbeat, getSetupStatus, setupInitialAdmin } from '../controllers/authController';
import { authMiddleware, requireAdmin } from '../middlewares/auth';

const router = Router();

router.get('/setup-status', getSetupStatus);
router.post('/setup-initial-admin', setupInitialAdmin);
router.post('/login', login);
router.post('/logout', authMiddleware, logout);
router.post('/heartbeat', authMiddleware, heartbeat);
router.get('/me', authMiddleware, me);
router.post('/change-password', authMiddleware, requireAdmin, changePassword);

export default router;
