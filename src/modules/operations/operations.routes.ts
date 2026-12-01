import { Router, Request, Response, NextFunction } from 'express';
import { OperationsController } from './operations.controller.js';
import { verifyToken } from '../../utils/jwt.js';
import { fromUuid } from '../internal/id-mapper.js';
import { env } from '../../config/env.js';
import { resolveInternalTenant } from '../internal/internal.auth.js';
import { errorResponse } from '../../utils/response.js';

export const operationsRoutes = Router();

// Strict authentication: requires either a valid TENANT_USER JWT or a valid internal x-service-token
operationsRoutes.use((req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const payload = verifyToken(authHeader.split(' ')[1]);
      if (payload.type === 'TENANT_USER') {
        const jwtTenantId = fromUuid(payload.tenantId) || payload.tenantId;
        const headerTenantId = req.headers['x-tenant-id'] as string | undefined;
        if (headerTenantId && headerTenantId !== jwtTenantId) {
          return errorResponse(res, 'Security violation: Cross-tenant access denied.', 403);
        }
        req.tenantUser = payload;
        req.tenantId = jwtTenantId;
        return next();
      }
    } catch {
      return errorResponse(res, 'Invalid or expired authentication token.', 401);
    }
  }

  const serviceToken = req.headers['x-service-token'] as string | undefined;
  if (serviceToken && env.CORE_SERVICE_TOKEN && serviceToken === env.CORE_SERVICE_TOKEN) {
    return resolveInternalTenant(req as any, res, next);
  }

  return errorResponse(res, 'Authentication required.', 401);
});

// Service Areas
operationsRoutes.get('/service-areas', OperationsController.listServiceAreas);
operationsRoutes.post('/service-areas', OperationsController.createServiceArea);
operationsRoutes.put('/service-areas/:serviceAreaId', OperationsController.updateServiceArea);
operationsRoutes.delete('/service-areas/:serviceAreaId', OperationsController.deleteServiceArea);

// Follow-Up Settings
operationsRoutes.get('/follow-up-settings', OperationsController.getFollowUpSettings);
operationsRoutes.put('/follow-up-settings', OperationsController.updateFollowUpSettings);

// Technician Check-Ins
operationsRoutes.get('/technician-check-ins', OperationsController.listTechnicianCheckIns);
operationsRoutes.post('/technician-check-ins', OperationsController.recordTechnicianCheckIn);

// AI Technician Match Recommendations
operationsRoutes.get('/jobs/:jobId/technician-recommendations', OperationsController.recommendTechnicians);

// AI Agent Prompt Studio & Version Rollback
operationsRoutes.get('/agent-settings', OperationsController.getAgentSettings);
operationsRoutes.put('/agent-settings', OperationsController.updateAgentSettings);
operationsRoutes.get('/agent-prompt-versions', OperationsController.listPromptVersions);
operationsRoutes.post('/agent-prompt-versions/:version/restore', OperationsController.restorePromptVersion);
operationsRoutes.post('/agent-prompt/reset-to-default', OperationsController.resetPromptToDefault);
