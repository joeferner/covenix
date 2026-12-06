/**
 * Where a decorator may be used. Decorators that work on both classes and
 * methods (`@Returns`, `@Security`, `@Use`) carry no marker.
 */
type DecoratorPosition = 'class' | 'method' | 'parameter';

interface DecoratorInfo {
  /** Display name used in error messages, e.g. `'@Get()'`. */
  label: string;
  position: DecoratorPosition;
}

const DECORATOR_INFO = Symbol('covenix:decorator');

type MarkedDecorator = { [DECORATOR_INFO]?: DecoratorInfo };

function mark<T extends object>(decorator: T, label: string, position: DecoratorPosition): T {
  Object.defineProperty(decorator, DECORATOR_INFO, { value: { label, position } });
  return decorator;
}

/**
 * Tags a covenix decorator as method-only so {@link applyDecorators} can reject
 * it, by name, when it ends up on a class. Returns the same function.
 *
 * @internal
 */
export function methodOnly(label: string, decorator: MethodDecorator): MethodDecorator {
  return mark(decorator, label, 'method');
}

/** Tags a covenix decorator as class-only. See {@link methodOnly}. @internal */
export function classOnly(label: string, decorator: ClassDecorator): ClassDecorator {
  return mark(decorator, label, 'class');
}

/**
 * Tags a covenix parameter decorator so {@link applyDecorators} can reject it.
 * See {@link methodOnly}. @internal
 */
export function parameterOnly(label: string, decorator: ParameterDecorator): ParameterDecorator {
  return mark(decorator, label, 'parameter');
}

function describeTarget(target: object, propertyKey: string | symbol | undefined): string {
  if (propertyKey === undefined) {
    return `class ${(target as { name?: string }).name || '(anonymous)'}`;
  }
  const className = (target as { constructor?: { name?: string } }).constructor?.name;
  return `method ${className ? `${className}.` : ''}${String(propertyKey)}`;
}

/**
 * Composes several decorators into one, so an app can bundle covenix decorators
 * into its own (e.g. "requires a session and documents the `401`"). The result
 * can be used on a **controller class** or on a **route method**, wherever every
 * decorator it bundles is allowed.
 *
 * **Order:** `applyDecorators(A, B)` behaves exactly like writing `@A` above
 * `@B`. TypeScript evaluates stacked decorators bottom-up, so the decorators are
 * invoked last-to-first (`B`, then `A`), and a decorator that returns a new
 * descriptor/constructor hands it to the next one. Stacked metadata such as
 * `@Use` middleware and `@Security` alternatives therefore ends up in the order
 * the arguments are listed.
 *
 * **Typing:** when every decorator works on both classes and methods (`@Returns`,
 * `@Security`, `@Use`) the result does too. Including a method-only decorator
 * (`@Get`, `@Body`, `@Summary`, ...) makes the result a `MethodDecorator`, and
 * including a class-only one (`@Route`, `@Tags`) makes it a `ClassDecorator`, so
 * putting it in the wrong place is a compile error. Parameter decorators
 * (`@Param`, `@BodyParam`, ...) are not accepted: apply those directly to the
 * parameter.
 *
 * At runtime the composite also throws a descriptive error, naming the offending
 * decorator, if a covenix method-only decorator reaches a class, a class-only
 * decorator reaches a method, or a parameter decorator is included (e.g. via a
 * cast or from JavaScript). Your own decorators are applied as given; covenix
 * can't tell where they are allowed.
 *
 * @param decorators - The decorators to apply, in the order you would stack them.
 * @returns A decorator that applies all of them.
 *
 * @example
 * ```ts
 * export const Authenticated = () =>
 *   applyDecorators(
 *     Security('session'),
 *     Returns(401, ProblemDetailsSchema, { description: 'Missing or invalid session token' }),
 *   );
 *
 * @Route('admin')
 * @Authenticated() // every route in the controller
 * class AdminController {}
 *
 * class UsersController {
 *   @Get('me')
 *   @Authenticated() // just this route
 *   me() {}
 * }
 * ```
 */
export function applyDecorators(
  ...decorators: (ClassDecorator & MethodDecorator)[]
): ClassDecorator & MethodDecorator;
export function applyDecorators(...decorators: MethodDecorator[]): MethodDecorator;
export function applyDecorators(...decorators: ClassDecorator[]): ClassDecorator;
export function applyDecorators(
  ...decorators: (ClassDecorator | MethodDecorator)[]
): ClassDecorator & MethodDecorator {
  const composite = (
    target: object,
    propertyKey?: string | symbol,
    descriptor?: PropertyDescriptor | number,
  ): unknown => {
    const where = describeTarget(target, propertyKey);
    if (typeof descriptor === 'number') {
      throw new TypeError(
        `applyDecorators(): the composed decorator cannot be used on a parameter (${where}, parameter ${descriptor}); ` +
          'apply parameter decorators directly to the parameter.',
      );
    }
    const position: DecoratorPosition = propertyKey === undefined ? 'class' : 'method';
    // Validate everything before applying anything.
    for (const decorator of decorators) {
      const info = (decorator as MarkedDecorator)[DECORATOR_INFO];
      if (info === undefined || info.position === position) {
        continue;
      }
      if (info.position === 'parameter') {
        throw new TypeError(
          `applyDecorators(): ${info.label} is a parameter decorator and cannot be composed (applied to ${where}); ` +
            'apply it directly to the parameter.',
        );
      }
      throw new TypeError(
        `applyDecorators(): ${info.label} is a ${info.position} decorator and cannot be applied to a ${position} (${where}).`,
      );
    }

    // Bottom-up, like stacked decorators: the last argument runs first.
    if (propertyKey === undefined) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- ClassDecorator's own constraint
      let ctor = target as Function;
      for (let i = decorators.length - 1; i >= 0; i--) {
        const result = (decorators[i] as ClassDecorator)(ctor);
        if (result !== undefined) {
          ctor = result;
        }
      }
      return ctor === target ? undefined : ctor;
    }
    let current = descriptor;
    for (let i = decorators.length - 1; i >= 0; i--) {
      const result = (decorators[i] as MethodDecorator)(
        target,
        propertyKey,
        current as PropertyDescriptor,
      );
      if (result !== undefined) {
        current = result;
      }
    }
    return current === descriptor ? undefined : current;
  };
  return composite as ClassDecorator & MethodDecorator;
}
