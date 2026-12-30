import type { Request, Response, NextFunction } from 'express';
import { getScripts, generateScriptTags, withDomain } from './ServerTag.js';
import { HEAD_START, hasServerTag, insertionIndex } from './html.js';
import type {
  ServerTagMiddlewareOptions,
  ServerTagMiddleware,
  ScriptAttributes,
  InjectScriptsFunction,
  RenderServerTagsFunction,
} from './types.js';

/**
 * Responses whose page has been through automatic injection. When the middleware
 * runs twice for a request (once for the app, once for the route), the one that
 * ran last decides, and the other must not add a tag of its own.
 */
const injected = new WeakSet<Response>();

/**
 * Whether `res.send` will send this string as HTML. Without a Content-Type,
 * Express sets text/html itself, but only inside `send`.
 */
function sendsHtml(res: Response): boolean {
  const contentType = res.get('Content-Type');
  return !contentType || contentType.includes('text/html');
}

/**
 * ServerTag Express middleware
 */
export function serverTagMiddleware(
  options: ServerTagMiddlewareOptions
): ServerTagMiddleware {
  const {
    remoteUrl,
    domain,
    cacheInterval = 300,
    injectIntoHtml = true,
    injectPosition = HEAD_START,
    scriptAttributes = {},
    onError,
    shouldInject = () => true,
    ...fetchOptions
  } = options;

  if (!remoteUrl) {
    throw new Error('ServerTag middleware requires a remoteUrl option');
  }

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      // Fetch scripts and store in res.locals for use in templates
      // The site's domain selects its own script list (see withDomain).
      const sourcesUrl = withDomain(remoteUrl, domain ?? req.hostname);
      const scriptData = await getScripts(sourcesUrl, { cacheInterval, ...fetchOptions });
      res.locals.serverTagScripts = scriptData.js;
      res.locals.serverTagHtml = generateScriptTags(scriptData.js, scriptAttributes);

      // Auto-inject into HTML responses if enabled. res.render() sends its page
      // through res.send() too.
      if (injectIntoHtml && res.locals.serverTagHtml && shouldInject(req, res)) {
        const originalSend = res.send.bind(res) as (...args: any[]) => Response;

        res.send = function(this: Response, ...args: any[]): Response {
          if (typeof args[0] === 'string' && sendsHtml(res) && !injected.has(res)) {
            injected.add(res);
            args[0] = injectScripts(args[0], scriptData.js, scriptAttributes, injectPosition);
          }

          return originalSend(...args);
        };
      }

      next();
    } catch (error) {
      console.error('ServerTag middleware error:', error);

      // Set empty defaults
      res.locals.serverTagScripts = [];
      res.locals.serverTagHtml = '';

      if (onError) {
        onError(error as Error, req, res);
      }

      next(); // Continue even if script loading fails
    }
  };
}

/**
 * Helper function to manually inject scripts into HTML. A page that already has
 * the tag, or has no place for it, comes back unchanged.
 */
export const injectScripts: InjectScriptsFunction = (
  html: string,
  scripts: string[],
  attributes: ScriptAttributes = {},
  position: string = HEAD_START
): string => {
  if (!html || !scripts || scripts.length === 0) {
    return html;
  }

  const scriptsHtml = generateScriptTags(scripts, attributes);
  if (!scriptsHtml || hasServerTag(html, scripts, attributes)) return html;

  const index = insertionIndex(html, position);
  if (index === -1) return html;
  return `${html.slice(0, index)}${scriptsHtml}\n${html.slice(index)}`;
};

/**
 * Template helper function for use in template engines
 */
export const renderServerTags: RenderServerTagsFunction = (
  res: Response,
  attributes: ScriptAttributes = {}
): string => {
  const scripts = res.locals.serverTagScripts || [];
  return generateScriptTags(scripts, attributes);
};

/**
 * Higher-order function to create multiple middleware instances
 */
export function createServerTagMiddleware(
  defaultOptions: Partial<ServerTagMiddlewareOptions> = {}
) {
  return function(options: ServerTagMiddlewareOptions): ServerTagMiddleware {
    return serverTagMiddleware({ ...defaultOptions, ...options });
  };
}

/**
 * Conditional middleware that only applies ServerTag to specific routes
 */
export function conditionalServerTag(
  condition: (req: Request, res: Response) => boolean,
  options: ServerTagMiddlewareOptions
): ServerTagMiddleware {
  const middleware = serverTagMiddleware(options);
  
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (condition(req, res)) {
      return middleware(req, res, next);
    }
    next();
  };
}

/**
 * Route-specific middleware factory
 */
export function routeServerTag(
  routes: string | string[] | RegExp,
  options: ServerTagMiddlewareOptions
): ServerTagMiddleware {
  const routeArray = Array.isArray(routes) ? routes : [routes];
  const middleware = serverTagMiddleware(options);

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const shouldApply = routeArray.some(route => {
      if (typeof route === 'string') {
        return req.path === route || req.path.startsWith(route);
      }
      if (route instanceof RegExp) {
        return route.test(req.path);
      }
      return false;
    });

    if (shouldApply) {
      return middleware(req, res, next);
    }
    next();
  };
} 