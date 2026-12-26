const twgl = require('twgl.js');

const Rectangle = require('./Rectangle');
const RenderConstants = require('./RenderConstants');
const ShaderManager = require('./ShaderManager');
const EffectTransform = require('./EffectTransform');
const log = require('./util/log');
const Geometry = require('./GraphicGeometry');
const Projective = require('./ProjectiveTransform');
const CostumeMask = require('./CostumeMask');

const NINE_SLICE_FIELDS = ['width', 'height', 'left', 'right', 'top', 'bottom'];
const MASK_FIELDS = ['skinId', 'mode', 'space', 'inverted', 'x', 'y', 'width', 'height'];
const CLIP_FIELDS = ['type', 'space', 'inverted', 'left', 'right', 'bottom', 'top', 'radius'];
const sameFields = (a, b, fields) => a === b || Boolean(a && b && fields.every(key => a[key] === b[key]));
const sameArray = (a, b) => a === b || Boolean(a && b && a.length === b.length &&
    a.every((value, i) => value === b[i]));
const samePerspective = (a, b) => a === b || Boolean(a && b && sameArray(a.frame, b.frame) &&
    a.corners.length === b.corners.length && a.corners.every((point, i) => sameArray(point, b.corners[i])));


/**
 * An internal workspace for calculating texture locations from world vectors
 * this is REUSED for memory conservation reasons
 * @type {twgl.v3}
 */
const __isTouchingPosition = twgl.v3.create();
const __maskedTouchingColor = new Uint8ClampedArray(4);
const FLOATING_POINT_ERROR_ALLOWANCE = 1e-6;

/**
 * Convert a scratch space location into a texture space float.  Uses the
 * internal __isTouchingPosition as a return value, so this should be copied
 * if you ever need to get two local positions and store both.  Requires that
 * the drawable inverseMatrix is up to date.
 *
 * @param {Drawable} drawable The drawable to get the inverse matrix and uniforms from
 * @param {twgl.v3} vec [x,y] scratch space vector
 * @return {?twgl.v3} Texture coordinates and opacity, or null if clipped.
 */
const getLocalPosition = (drawable, vec) => {
    if (drawable._scale[0] === 0 || drawable._scale[1] === 0) return null;
    const compositor = drawable._renderer._containerCompositor;
    if (compositor && compositor.active && compositor.isPointClipped(drawable._id, vec)) return null;
    if (compositor && compositor.active) vec = compositor.unwarpPoint(drawable._id, vec);
    // Transform from world coordinates to Drawable coordinates.
    const localPosition = __isTouchingPosition;
    const v0 = vec[0];
    const v1 = vec[1];
    const m = drawable._inverseMatrix;
    // var v2 = v[2];
    const d = (v0 * m[3]) + (v1 * m[7]) + m[15];
    // The RenderWebGL quad flips the texture's X axis. So rendered bottom
    // left is 1, 0 and the top right is 0, 1. Flip the X axis so
    // localPosition matches that transformation.
    localPosition[0] = 0.5 - (((v0 * m[0]) + (v1 * m[4]) + m[12]) / d);
    localPosition[1] = (((v0 * m[1]) + (v1 * m[5]) + m[13]) / d) + 0.5;
    if (!Number.isFinite(localPosition[0]) || !Number.isFinite(localPosition[1])) return null;
    // Fix floating point issues near 0. Filed https://github.com/LLK/scratch-render/issues/688 that
    // they're happening in the first place.
    // TODO: Check if this can be removed after render pull 479 is merged
    if (Math.abs(localPosition[0]) < FLOATING_POINT_ERROR_ALLOWANCE) localPosition[0] = 0;
    if (Math.abs(localPosition[1]) < FLOATING_POINT_ERROR_ALLOWANCE) localPosition[1] = 0;
    // A zero-width source slice maps even out-of-quad points to its border texel.
    // Reject them before remapping. Sentinel UVs can still hit a one-pixel silhouette.
    if (drawable._nineSlice && (localPosition[0] < 0 || localPosition[0] > 1 ||
        localPosition[1] < 0 || localPosition[1] > 1)) return null;
    const maskOpacity = drawable.maskOpacity(localPosition);
    if (drawable.isTexturePositionClipped(localPosition, maskOpacity)) return null;
    drawable.mapTexturePosition(localPosition, localPosition);
    // Apply texture effect transform if the localPosition is within the drawable's space,
    // and any effects are currently active.
    if (drawable.enabledEffects !== 0 &&
        (localPosition[0] >= 0 && localPosition[0] < 1) &&
        (localPosition[1] >= 0 && localPosition[1] < 1)) {

        EffectTransform.transformPoint(drawable, localPosition, localPosition);
    }
    localPosition[2] = maskOpacity;
    return localPosition;
};

class Drawable {
    /**
     * An object which can be drawn by the renderer.
     * @todo double-buffer all rendering state (position, skin, effects, etc.)
     * @param {!int} id - This Drawable's unique ID.
     * @param {!RenderWebGL} renderer - The renderer that created this Drawable
     * @constructor
     */
    constructor (id, renderer) {
        /** @type {!int} */
        this._id = id;
        this._renderer = renderer;

        /**
         * The uniforms to be used by the vertex and pixel shaders.
         * Some of these are used by other parts of the renderer as well.
         * @type {Object.<string,*>}
         * @private
         */
        this._uniforms = {
            /**
             * The model matrix, to concat with projection at draw time.
             * @type {module:twgl/m4.Mat4}
             */
            u_modelMatrix: twgl.m4.identity(),

            /**
             * The color to use in the silhouette draw mode.
             * @type {Array<number>}
             */
            u_silhouetteColor: Drawable.color4fFromID(this._id),
            u_clipPlane: [0, 0, 0],
            ...Geometry.clipUniforms(null),
            ...CostumeMask.defaults(),
            u_sliceX: [0, 0, 0, 0],
            u_sliceY: [0, 0, 0, 0]
        };

        // Effect values are uniforms too
        const numEffects = ShaderManager.EFFECTS.length;
        for (let index = 0; index < numEffects; ++index) {
            const effectName = ShaderManager.EFFECTS[index];
            const effectInfo = ShaderManager.EFFECT_INFO[effectName];
            const converter = effectInfo.converter;
            this._uniforms[effectInfo.uniformName] = converter(0);
        }

        this._position = twgl.v3.create(0, 0);
        this._unroundedPosition = [0, 0];
        this._parentTransform = [1, 0, 0, 1, 0, 0];
        this._parentScale = 1;
        this._hasParentTransform = false;
        this._scale = twgl.v3.create(100, 100);
        this._direction = 90;
        this._transformDirty = true;
        this._rotationMatrix = twgl.m4.identity();
        this._rotationTransformDirty = true;
        this._rotationAdjusted = twgl.v3.create();
        this._rotationCenterDirty = true;
        this._skinScale = twgl.v3.create(0, 0, 0);
        this._skinScaleDirty = true;
        this._inverseMatrix = twgl.m4.identity();
        this._inverseTransformDirty = true;
        this._visible = true;
        this._clipPlane = null;
        this._clipShape = null;
        this._clipOffset = [0, 0];
        this._nineSlice = null;
        this._perspective = null;
        this._perspectiveMatrix = null;
        this._geometryOffset = [0, 0];
        this._costumeMask = null;

        /** A bitmask identifying which effects are currently in use.
         * @readonly
         * @type {int} */
        this.enabledEffects = 0;

        /** @todo move convex hull functionality, maybe bounds functionality overall, to Skin classes */
        this._convexHullPoints = null;
        this._convexHullDirty = true;

        // The precise bounding box will be from the transformed convex hull points,
        // so initialize the array of transformed hull points in setConvexHullPoints.
        // Initializing it once per convex hull recalculation avoids unnecessary creation of twgl.v3 objects.
        this._transformedHullPoints = null;
        this._transformedHullDirty = true;

        this._skinWasAltered = this._skinWasAltered.bind(this);

        this.isTouching = this._isTouchingNever;

        this._highQuality = false;

        /**
         * If false, this drawable will be ignored by pick() by default.
         * The drawable may still be considered by pick() if its ID is explicitly given to pick().
         */
        this.interactive = true;
    }

    setHighQuality (highQuality) {
        this._highQuality = highQuality;
    }

    /**
     * Dispose of this Drawable. Do not use it after calling this method.
     */
    dispose () {
        // Use the setter: disconnect events
        this.skin = null;
    }

    /**
     * Mark this Drawable's transform as dirty.
     * It will be recalculated next time it's needed.
     */
    setTransformDirty () {
        if ((this._clipShape && this._clipShape.space === 'stage') ||
            (this._costumeMask && this._costumeMask.space === 'stage')) this.setConvexHullDirty();
        this._transformDirty = true;
        this._inverseTransformDirty = true;
        this._transformedHullDirty = true;
    }

    /**
     * @returns {number} The ID for this Drawable.
     */
    get id () {
        return this._id;
    }

    /**
     * @returns {Skin} the current skin for this Drawable.
     */
    get skin () {
        return this._skin;
    }

    /**
     * @param {Skin} newSkin - A new Skin for this Drawable.
     */
    set skin (newSkin) {
        if (this._skin !== newSkin) {
            this._skin = newSkin;
            this._skinWasAltered();
        }
    }

    /**
     * @returns {Array<number>} the current scaling percentages applied to this Drawable. [100,100] is normal size.
     */
    get scale () {
        return [this._scale[0] * this._parentScale, this._scale[1] * this._parentScale];
    }

    updateParentTransform (matrix) {
        if (!Array.isArray(matrix) || matrix.length !== 6 || !matrix.every(Number.isFinite)) {
            throw new Error('Invalid drawable parent transform');
        }
        if (matrix.every((n, i) => n === this._parentTransform[i])) return;
        this._parentTransform = matrix.slice();
        this._hasParentTransform = matrix.some((n, i) => n !== (i === 0 || i === 3 ? 1 : 0));
        // Rounding local coordinates can become a large world-space jump when a
        // parent scales them. Restore the requested position before composing it.
        this.updatePosition(this._unroundedPosition);
        // sqrt(norm1 * normInfinity) bounds the maximum stretch, including shear.
        this._parentScale = Math.sqrt(
            Math.max(Math.abs(matrix[0]) + Math.abs(matrix[1]), Math.abs(matrix[2]) + Math.abs(matrix[3])) *
            Math.max(Math.abs(matrix[0]) + Math.abs(matrix[2]), Math.abs(matrix[1]) + Math.abs(matrix[3])));
        this.setTransformDirty();
        this._renderer.dirty = true;
    }

    getWorldPosition () {
        const p = this._parentTransform;
        return [(p[0] * this._position[0]) + (p[2] * this._position[1]) + p[4],
            (p[1] * this._position[0]) + (p[3] * this._position[1]) + p[5]];
    }

    /**
     * @returns {object.<string, *>} the shader uniforms to be used when rendering this Drawable.
     */
    getUniforms () {
        if (this._transformDirty) {
            this._calculateTransform();
        }
        this._updateClipUniform();
        this._updateGeometryUniforms();
        return this._uniforms;
    }

    /**
     * Keep the half-plane nx*x + ny*y <= distance in costume coordinates (+y up).
     * Clipping is applied before texture effects, in both GPU and CPU rendering.
     * @param {?Array<number>} plane [nx, ny, distance], or null to disable.
     */
    updateClipPlane (plane) {
        if (plane && (plane.length !== 3 || !plane.every(Number.isFinite))) {
            throw new Error('Invalid drawable clip plane');
        }
        if ((!plane && !this._clipPlane) || (plane && this._clipPlane &&
            plane.every((value, index) => value === this._clipPlane[index]))) return;
        this._clipPlane = plane ? plane.slice() : null;
        this._renderer.dirty = true;
        this.setConvexHullDirty();
        this._updateClipUniform();
        this._updateGeometryUniforms();
    }

    _updateClipUniform () {
        const out = this._uniforms.u_clipPlane;
        if (!this._clipPlane || !this.skin) {
            out[0] = out[1] = out[2] = 0;
            return;
        }
        const [nx, ny, distance] = this._clipPlane;
        const [width, height] = this.getGeometrySize();
        const center = this.getGeometryCenter();
        // Normalize to keep fragment shader mediump arithmetic within range.
        const divisor = Math.max(1, Math.abs(nx * width), Math.abs(ny * height),
            Math.abs(distance + (nx * center[0]) - (ny * center[1])));
        out[0] = nx * width / divisor;
        out[1] = -ny * height / divisor;
        out[2] = (distance + (nx * center[0]) - (ny * center[1])) / divisor;
    }

    /**
     * Test an uneffected texture position after updating CPU render attributes.
     * @param {Array<number>} point Texture coordinates.
     * @param {number} [opacity] Precomputed mask opacity for the same point.
     * @returns {boolean} Whether this point is clipped.
     */
    isTexturePositionClipped (point, opacity = this.maskOpacity(point)) {
        const plane = this._uniforms.u_clipPlane;
        return Geometry.clipped(this._uniforms, this._uniforms.u_clipStage ? this.stagePosition(point) : point) ||
            opacity <= 0 || ((point[0] * plane[0]) + (point[1] * plane[1])) > plane[2];
    }

    updateNineSlice (value) {
        if (sameFields(value, this._nineSlice, NINE_SLICE_FIELDS)) return;
        this._nineSlice = value ? Object.assign({}, value) : null;
        this._skinWasAltered();
    }

    updatePerspective (value, offset = [0, 0]) {
        if (samePerspective(value, this._perspective) &&
            offset.every((n, i) => n === this._geometryOffset[i])) return;
        this._perspective = value ? {frame: value.frame ? value.frame.slice() : null,
            corners: value.corners.map(point => point.slice())} : null;
        this._perspectiveMatrix = value && value.frame ? Projective.matrix(value.frame, value.corners) : null;
        this._geometryOffset = offset.slice();
        this._skinWasAltered();
    }

    updateCostumeMask (value) {
        if (sameFields(value, this._costumeMask, MASK_FIELDS)) return;
        this._costumeMask = value ? {...value} : null;
        this.setConvexHullDirty();
        this._renderer.dirty = true;
    }

    get maskSkin () {
        return this._costumeMask && this._renderer._allSkins[this._costumeMask.skinId];
    }

    stagePosition (uv) {
        const p = twgl.m4.transformPoint(this._uniforms.u_modelMatrix, [0.5 - uv[0], uv[1] - 0.5, 0]);
        const compositor = this._renderer._containerCompositor;
        return compositor && compositor.active ? compositor.warpPoint(this._id, p) : p;
    }

    maskOpacity (uv) {
        return CostumeMask.opacity(this._uniforms, this.maskSkin,
            this._uniforms.u_maskStage ? this.stagePosition(uv) : uv);
    }

    updateClipShape (shape, offset = [0, 0]) {
        if (sameFields(shape, this._clipShape, CLIP_FIELDS) &&
            offset.every((n, i) => n === this._clipOffset[i])) return;
        this._clipShape = shape ? Object.assign({}, shape) : null;
        this._clipOffset = offset.slice();
        this.setConvexHullDirty();
        this._renderer.dirty = true;
    }

    getGeometrySize () {
        const size = this.skin.size;
        const n = this._nineSlice;
        return n ? [Math.max(n.width, Math.min(size[0], n.left + n.right), 0.01),
            Math.max(n.height, Math.min(size[1], n.top + n.bottom), 0.01)] : size;
    }

    getGeometryCenter () {
        const center = this.skin.rotationCenter;
        if (!this._nineSlice) return center;
        const size = this.getGeometrySize();
        return [center[0] * size[0] / Math.max(this.skin.size[0], 0.01),
            center[1] * size[1] / Math.max(this.skin.size[1], 0.01)];
    }

    _updateGeometryUniforms () {
        if (!this.skin) return;
        const [w, h] = this.getGeometrySize();
        const [cx, cy] = this.getGeometryCenter();
        const stageMapping = [1, 0, 0, 1, 0, 0];
        this._uniforms.u_clipStage = this._clipShape && this._clipShape.space === 'stage' ? 1 : 0;
        this._uniforms.u_maskStage = this._costumeMask && this._costumeMask.space === 'stage' ? 1 : 0;
        const localMapping = [w, 0, 0, -h, -cx + this._clipOffset[0], cy + this._clipOffset[1]];
        Object.assign(this._uniforms, Geometry.clipUniforms(this._clipShape,
            this._clipShape && this._clipShape.space === 'stage' ? stageMapping : localMapping));
        Object.assign(this._uniforms, CostumeMask.uniforms(this.maskSkin ? this._costumeMask : null,
            this._costumeMask && this._costumeMask.space === 'stage' ? stageMapping : localMapping));
        const n = this._nineSlice;
        this._uniforms.u_sliceX = n && this.skin.size[0] > 0 ?
            Geometry.sliceAxis(this.skin.size[0], w, n.left, n.right) : [0, 0, 0, 0];
        this._uniforms.u_sliceY = n && this.skin.size[1] > 0 ?
            Geometry.sliceAxis(this.skin.size[1], h, n.top, n.bottom) : [0, 0, 0, 0];
    }

    mapTexturePosition (point, out) {
        out[0] = Geometry.mapAxis(point[0], this._uniforms.u_sliceX);
        out[1] = Geometry.mapAxis(point[1], this._uniforms.u_sliceY);
        return out;
    }

    /**
     * @returns {boolean} whether this Drawable is visible.
     */
    getVisible () {
        return this._visible;
    }

    /**
     * Update the position if it is different. Marks the transform as dirty.
     * @param {Array.<number>} position A new position.
     */
    updatePosition (position) {
        this._unroundedPosition[0] = position[0];
        this._unroundedPosition[1] = position[1];
        const precise = this._highQuality || this._hasParentTransform;
        const x = precise ? position[0] : Math.round(position[0]);
        const y = precise ? position[1] : Math.round(position[1]);
        if (this._position[0] !== x || this._position[1] !== y) {
            this._position[0] = x;
            this._position[1] = y;
            this._renderer.dirty = true;
            this.setTransformDirty();
        }
    }

    /**
     * Update the direction if it is different. Marks the transform as dirty.
     * @param {number} direction A new direction.
     */
    updateDirection (direction) {
        if (this._direction !== direction) {
            this._direction = direction;
            this._renderer.dirty = true;
            this._rotationTransformDirty = true;
            this.setTransformDirty();
        }
    }

    /**
     * Update the scale if it is different. Marks the transform as dirty.
     * @param {Array.<number>} scale A new scale.
     */
    updateScale (scale) {
        if (this._scale[0] !== scale[0] ||
            this._scale[1] !== scale[1]) {
            this._scale[0] = scale[0];
            this._scale[1] = scale[1];
            this._renderer.dirty = true;
            this._rotationCenterDirty = true;
            this._skinScaleDirty = true;
            this.setTransformDirty();
        }
    }

    /**
     * Update visibility if it is different. Marks the convex hull as dirty.
     * @param {boolean} visible A new visibility state.
     */
    updateVisible (visible) {
        if (this._visible !== visible) {
            this._visible = visible;
            this._renderer.dirty = true;
            this.setConvexHullDirty();
        }
    }

    /**
     * Update an effect. Marks the convex hull as dirty if the effect changes shape.
     * @param {string} effectName The name of the effect.
     * @param {number} rawValue A new effect value.
     */
    updateEffect (effectName, rawValue) {
        this._renderer.dirty = true;
        const effectInfo = ShaderManager.EFFECT_INFO[effectName];
        if (rawValue) {
            this.enabledEffects |= effectInfo.mask;
        } else {
            this.enabledEffects &= ~effectInfo.mask;
        }
        const converter = effectInfo.converter;
        this._uniforms[effectInfo.uniformName] = converter(rawValue);
        if (effectInfo.shapeChanges) {
            this.setConvexHullDirty();
        }
    }

    /**
     * Update the position, direction, scale, or effect properties of this Drawable.
     * @deprecated Use specific update* methods instead.
     * @param {object.<string,*>} properties The new property values to set.
     */
    updateProperties (properties) {
        if ('position' in properties) {
            this.updatePosition(properties.position);
        }
        if ('direction' in properties) {
            this.updateDirection(properties.direction);
        }
        if ('scale' in properties) {
            this.updateScale(properties.scale);
        }
        if ('visible' in properties) {
            this.updateVisible(properties.visible);
        }
        const numEffects = ShaderManager.EFFECTS.length;
        for (let index = 0; index < numEffects; ++index) {
            const effectName = ShaderManager.EFFECTS[index];
            if (effectName in properties) {
                this.updateEffect(effectName, properties[effectName]);
            }
        }
    }

    /**
     * Calculate the transform to use when rendering this Drawable.
     * @private
     */
    _calculateTransform () {
        if (this._rotationTransformDirty) {
            const rotation = (270 - this._direction) * Math.PI / 180;

            // Calling rotationZ sets the destination matrix to a rotation
            // around the Z axis setting matrix components 0, 1, 4 and 5 with
            // cosine and sine values of the rotation.
            // twgl.m4.rotationZ(rotation, this._rotationMatrix);

            // twgl assumes the last value set to the matrix was anything.
            // Drawable knows, it was another rotationZ matrix, so we can skip
            // assigning the values that will never change.
            const c = Math.cos(rotation);
            const s = Math.sin(rotation);
            this._rotationMatrix[0] = c;
            this._rotationMatrix[1] = s;
            // this._rotationMatrix[2] = 0;
            // this._rotationMatrix[3] = 0;
            this._rotationMatrix[4] = -s;
            this._rotationMatrix[5] = c;
            // this._rotationMatrix[6] = 0;
            // this._rotationMatrix[7] = 0;
            // this._rotationMatrix[8] = 0;
            // this._rotationMatrix[9] = 0;
            // this._rotationMatrix[10] = 1;
            // this._rotationMatrix[11] = 0;
            // this._rotationMatrix[12] = 0;
            // this._rotationMatrix[13] = 0;
            // this._rotationMatrix[14] = 0;
            // this._rotationMatrix[15] = 1;

            this._rotationTransformDirty = false;
        }

        // Adjust rotation center relative to the skin.
        if (this._rotationCenterDirty && this.skin !== null) {
            // twgl version of the following in function work.
            // let rotationAdjusted = twgl.v3.subtract(
            //     this.skin.rotationCenter,
            //     twgl.v3.divScalar(this.skin.size, 2, this._rotationAdjusted),
            //     this._rotationAdjusted
            // );
            // rotationAdjusted = twgl.v3.multiply(
            //     rotationAdjusted, this._scale, rotationAdjusted
            // );
            // rotationAdjusted = twgl.v3.divScalar(
            //     rotationAdjusted, 100, rotationAdjusted
            // );
            // rotationAdjusted[1] *= -1; // Y flipped to Scratch coordinate.
            // rotationAdjusted[2] = 0; // Z coordinate is 0.

            // Locally assign rotationCenter and skinSize to keep from having
            // the Skin getter properties called twice while locally assigning
            // their components for readability.
            const rotationCenter = this.getGeometryCenter();
            const skinSize = this.getGeometrySize();
            const center0 = rotationCenter[0];
            const center1 = rotationCenter[1];
            const skinSize0 = skinSize[0];
            const skinSize1 = skinSize[1];
            const scale0 = this._scale[0];
            const scale1 = this._scale[1];

            const rotationAdjusted = this._rotationAdjusted;
            rotationAdjusted[0] = (center0 - (skinSize0 / 2)) * scale0 / 100;
            rotationAdjusted[1] = ((center1 - (skinSize1 / 2)) * scale1 / 100) * -1;
            // rotationAdjusted[2] = 0;

            this._rotationCenterDirty = false;
        }

        if (this._skinScaleDirty && this.skin !== null) {
            // twgl version of the following in function work.
            // const scaledSize = twgl.v3.divScalar(
            //     twgl.v3.multiply(this.skin.size, this._scale),
            //     100
            // );
            // // was NaN because the vectors have only 2 components.
            // scaledSize[2] = 0;

            // Locally assign skinSize to keep from having the Skin getter
            // properties called twice.
            const skinSize = this.getGeometrySize();
            const scaledSize = this._skinScale;
            scaledSize[0] = skinSize[0] * this._scale[0] / 100;
            scaledSize[1] = skinSize[1] * this._scale[1] / 100;
            // scaledSize[2] = 0;

            this._skinScaleDirty = false;
        }

        const modelMatrix = this._uniforms.u_modelMatrix;

        // twgl version of the following in function work.
        // twgl.m4.identity(modelMatrix);
        // twgl.m4.translate(modelMatrix, this._position, modelMatrix);
        // twgl.m4.multiply(modelMatrix, this._rotationMatrix, modelMatrix);
        // twgl.m4.translate(modelMatrix, this._rotationAdjusted, modelMatrix);
        // twgl.m4.scale(modelMatrix, scaledSize, modelMatrix);

        // Drawable configures a 3D matrix for drawing in WebGL, but most values
        // will never be set because the inputs are on the X and Y position axis
        // and the Z rotation axis. Drawable can bring the work inside
        // _calculateTransform and greatly reduce the ammount of math and array
        // assignments needed.

        const scale0 = this._skinScale[0];
        const scale1 = this._skinScale[1];
        const rotation00 = this._rotationMatrix[0];
        const rotation01 = this._rotationMatrix[1];
        const rotation10 = this._rotationMatrix[4];
        const rotation11 = this._rotationMatrix[5];
        const adjusted0 = this._rotationAdjusted[0];
        const adjusted1 = this._rotationAdjusted[1];
        const position0 = this._position[0];
        const position1 = this._position[1];

        // Commented assignments show what the values are when the matrix was
        // instantiated. Those values will never change so they do not need to
        // be reassigned.
        modelMatrix[0] = scale0 * rotation00;
        modelMatrix[1] = scale0 * rotation01;
        // modelMatrix[2] = 0;
        modelMatrix[3] = 0;
        modelMatrix[4] = scale1 * rotation10;
        modelMatrix[5] = scale1 * rotation11;
        // modelMatrix[6] = 0;
        modelMatrix[7] = 0;
        // modelMatrix[8] = 0;
        // modelMatrix[9] = 0;
        // modelMatrix[10] = 1;
        // modelMatrix[11] = 0;
        modelMatrix[12] = (rotation00 * adjusted0) + (rotation10 * adjusted1) + position0;
        modelMatrix[13] = (rotation01 * adjusted0) + (rotation11 * adjusted1) + position1;
        // modelMatrix[14] = 0;
        modelMatrix[15] = 1;

        const p = this._parentTransform;
        for (const offset of [0, 4, 12]) {
            const x = modelMatrix[offset];
            const y = modelMatrix[offset + 1];
            modelMatrix[offset] = (p[0] * x) + (p[2] * y) + (offset === 12 ? p[4] : 0);
            modelMatrix[offset + 1] = (p[1] * x) + (p[3] * y) + (offset === 12 ? p[5] : 0);
        }
        if (this._perspective && this.skin) {
            const [w, h] = this.getGeometrySize();
            const [cx, cy] = this.getGeometryCenter();
            this._perspectiveMatrix = Projective.matrix(this._perspective.frame || [-cx, w - cx, cy - h, cy],
                this._perspective.corners);
            if (w > 0 && h > 0) {
                const quad = twgl.m4.scaling([-w, -h, 1]);
                quad[12] = (w / 2) - cx + this._geometryOffset[0];
                quad[13] = cy - (h / 2) + this._geometryOffset[1];
                const warp = twgl.m4.multiply(twgl.m4.inverse(quad),
                    twgl.m4.multiply(this._perspectiveMatrix, quad));
                twgl.m4.multiply(modelMatrix, warp, modelMatrix);
            }
        }
        this._transformDirty = false;
    }

    /**
     * Whether the Drawable needs convex hull points provided by the renderer.
     * @return {boolean} True when no convex hull known, or it's dirty.
     */
    needsConvexHullPoints () {
        return !this._convexHullPoints || this._convexHullDirty || this._convexHullPoints.length === 0;
    }

    /**
     * Set the convex hull to be dirty.
     * Do this whenever the Drawable's shape has possibly changed.
     */
    setConvexHullDirty () {
        this._convexHullDirty = true;
    }

    /**
     * Set the convex hull points for the Drawable.
     * @param {Array<Array<number>>} points Convex hull points, as [[x, y], ...]
     */
    setConvexHullPoints (points) {
        this._convexHullPoints = points;
        this._convexHullDirty = false;

        // Re-create the "transformed hull points" array.
        // We only do this when the hull points change to avoid unnecessary allocations and GC.
        this._transformedHullPoints = [];
        for (let i = 0; i < points.length; i++) {
            this._transformedHullPoints.push(twgl.v3.create());
        }
        this._transformedHullDirty = true;
    }

    /**
     * @function
     * @name isTouching
     * Check if the world position touches the skin.
     * The caller is responsible for ensuring this drawable's inverse matrix & its skin's silhouette are up-to-date.
     * @see updateCPURenderAttributes
     * @param {twgl.v3} vec World coordinate vector.
     * @return {boolean} True if the world position touches the skin.
     */

    // `updateCPURenderAttributes` sets this Drawable instance's `isTouching` method
    // to one of the following three functions:
    // If this drawable has no skin, set it to `_isTouchingNever`.
    // Otherwise, if this drawable uses nearest-neighbor scaling at its current scale, set it to `_isTouchingNearest`.
    // Otherwise, set it to `_isTouchingLinear`.
    // This allows several checks to be moved from the `isTouching` function to `updateCPURenderAttributes`.

    // eslint-disable-next-line no-unused-vars
    _isTouchingNever (vec) {
        return false;
    }

    _isTouchingNearest (vec) {
        const position = getLocalPosition(this, vec);
        return position !== null && this.skin.isTouchingNearest(position);
    }

    _isTouchingLinear (vec) {
        const position = getLocalPosition(this, vec);
        return position !== null && this.skin.isTouchingLinear(position);
    }

    _isTouchingNearestTexel (vec) {
        const position = getLocalPosition(this, vec);
        if (!position || position[0] < 0 || position[0] > 1 || position[1] < 0 || position[1] > 1) return false;
        return this.skin._silhouette.colorAtNearestTexel(position, __maskedTouchingColor)[3] > 0;
    }

    /**
     * Get the precise bounds for a Drawable.
     * This function applies the transform matrix to the known convex hull,
     * and then finds the minimum box along the axes.
     * Before calling this, ensure the renderer has updated convex hull points.
     * @param {?Rectangle} result optional destination for bounds calculation
     * @return {!Rectangle} Bounds for a tight box around the Drawable.
     */
    getBounds (result) {
        if (this.needsConvexHullPoints()) {
            throw new Error('Needs updated convex hull points before bounds calculation.');
        }
        if (this._transformDirty) {
            this._calculateTransform();
        }
        const transformedHullPoints = this._getTransformedHullPoints();
        // Search through transformed points to generate box on axes.
        result = result || new Rectangle();
        result.initFromPointsAABB(transformedHullPoints);
        return result;
    }

    /**
     * Get the precise bounds for the upper 8px slice of the Drawable.
     * Used for calculating where to position a text bubble.
     * Before calling this, ensure the renderer has updated convex hull points.
     * @param {?Rectangle} result optional destination for bounds calculation
     * @return {!Rectangle} Bounds for a tight box around a slice of the Drawable.
     */
    getBoundsForBubble (result) {
        if (this.needsConvexHullPoints()) {
            throw new Error('Needs updated convex hull points before bubble bounds calculation.');
        }
        if (this._transformDirty) {
            this._calculateTransform();
        }
        const slice = 8; // px, how tall the top slice to measure should be.
        const transformedHullPoints = this._getTransformedHullPoints();
        const maxY = Math.max.apply(null, transformedHullPoints.map(p => p[1]));
        const filteredHullPoints = transformedHullPoints.filter(p => p[1] > maxY - slice);
        // Search through filtered points to generate box on axes.
        result = result || new Rectangle();
        result.initFromPointsAABB(filteredHullPoints);
        return result;
    }

    /**
     * Get the rough axis-aligned bounding box for the Drawable.
     * Calculated by transforming the skin's bounds.
     * Note that this is less precise than the box returned by `getBounds`,
     * which is tightly snapped to account for a Drawable's transparent regions.
     * `getAABB` returns a much less accurate bounding box, but will be much
     * faster to calculate so may be desired for quick checks/optimizations.
     * @param {?Rectangle} result optional destination for bounds calculation
     * @return {!Rectangle} Rough axis-aligned bounding box for Drawable.
     */
    getAABB (result) {
        if (this._transformDirty) {
            this._calculateTransform();
        }
        const tm = this._uniforms.u_modelMatrix;
        result = result || new Rectangle();
        if (this._perspectiveMatrix) {
            result.initFromPointsAABB([[-0.5, -0.5, 0], [-0.5, 0.5, 0], [0.5, 0.5, 0], [0.5, -0.5, 0]]
                .map(point => twgl.m4.transformPoint(tm, point)));
        } else {
            result.initFromModelMatrix(tm);
        }
        return result;
    }

    /**
     * Return the best Drawable bounds possible without performing graphics queries.
     * I.e., returns the tight bounding box when the convex hull points are already
     * known, but otherwise return the rough AABB of the Drawable.
     * @param {?Rectangle} result optional destination for bounds calculation
     * @return {!Rectangle} Bounds for the Drawable.
     */
    getFastBounds (result) {
        if (!this.needsConvexHullPoints()) {
            return this.getBounds(result);
        }
        return this.getAABB(result);
    }

    /**
     * Transform all the convex hull points by the current Drawable's
     * transform. This allows us to skip recalculating the convex hull
     * for many Drawable updates, including translation, rotation, scaling.
     * @return {!Array.<!Array.number>} Array of glPoints which are Array<x, y>
     * @private
     */
    _getTransformedHullPoints () {
        if (!this._transformedHullDirty) {
            return this._transformedHullPoints;
        }

        const projection = twgl.m4.ortho(-1, 1, -1, 1, -1, 1);
        const skinSize = this.skin.size;
        const halfXPixel = 1 / skinSize[0] / 2;
        const halfYPixel = 1 / skinSize[1] / 2;
        const tm = twgl.m4.multiply(this._uniforms.u_modelMatrix, projection);
        for (let i = 0; i < this._convexHullPoints.length; i++) {
            const point = this._convexHullPoints[i];
            const dstPoint = this._transformedHullPoints[i];

            dstPoint[0] = 0.5 + (-point[0] / skinSize[0]) - halfXPixel;
            dstPoint[1] = (point[1] / skinSize[1]) - 0.5 + halfYPixel;
            twgl.m4.transformPoint(tm, dstPoint, dstPoint);
        }

        this._transformedHullDirty = false;

        return this._transformedHullPoints;
    }

    /**
     * Update the transform matrix and calculate it's inverse for collision
     * and local texture position purposes.
     */
    updateMatrix () {
        if (this._transformDirty) {
            this._calculateTransform();
        }
        // Get the inverse of the model matrix or update it.
        if (this._inverseTransformDirty) {
            const inverse = this._inverseMatrix;
            twgl.m4.copy(this._uniforms.u_modelMatrix, inverse);
            // The normal matrix uses a z scaling of 0 causing model[10] to be
            // 0. Getting a 4x4 inverse is impossible without a scaling in x, y,
            // and z.
            inverse[10] = 1;
            twgl.m4.inverse(inverse, inverse);
            this._inverseTransformDirty = false;
        }
    }

    /**
     * Update everything necessary to render this drawable on the CPU.
     */
    updateCPURenderAttributes () {
        this.updateMatrix();
        this._updateClipUniform();
        this._updateGeometryUniforms();
        // Include parent scaling so CPU sensing uses the same skin resolution as drawing.
        const maskSkin = this.maskSkin;
        if (maskSkin && maskSkin !== this.skin) maskSkin.updateSilhouette(this.scale);
        if (this.skin) {
            const scale = this.scale;
            this.skin.updateSilhouette(scale);

            if (this.skin === maskSkin) {
                // A shared texture is forced to NEAREST by the draw path, including the sprite itself.
                this.isTouching = this._isTouchingNearestTexel;
            } else if (this.skin.useNearest(scale, this)) {
                this.isTouching = this._isTouchingNearest;
            } else {
                this.isTouching = this._isTouchingLinear;
            }
        } else {
            log.warn(`Could not find skin for drawable with id: ${this._id}`);

            this.isTouching = this._isTouchingNever;
        }
    }

    /**
     * Respond to an internal change in the current Skin.
     */
    _skinWasAltered () {
        this._renderer.dirty = true;
        this._rotationCenterDirty = true;
        this._skinScaleDirty = true;
        this.setConvexHullDirty();
        this.setTransformDirty();
    }

    /**
     * Calculate a color to represent the given ID number. At least one component of
     * the resulting color will be non-zero if the ID is not RenderConstants.ID_NONE.
     * @param {int} id The ID to convert.
     * @returns {Array<number>} An array of [r,g,b,a], each component in the range [0,1].
     */
    static color4fFromID (id) {
        id -= RenderConstants.ID_NONE;
        const r = ((id >> 0) & 255) / 255.0;
        const g = ((id >> 8) & 255) / 255.0;
        const b = ((id >> 16) & 255) / 255.0;
        return [r, g, b, 1.0];
    }

    /**
     * Calculate the ID number represented by the given color. If all components of
     * the color are zero, the result will be RenderConstants.ID_NONE; otherwise the result
     * will be a valid ID.
     * @param {int} r The red value of the color, in the range [0,255].
     * @param {int} g The green value of the color, in the range [0,255].
     * @param {int} b The blue value of the color, in the range [0,255].
     * @returns {int} The ID represented by that color.
     */
    static color3bToID (r, g, b) {
        let id;
        id = (r & 255) << 0;
        id |= (g & 255) << 8;
        id |= (b & 255) << 16;
        return id + RenderConstants.ID_NONE;
    }

    /**
     * Sample a color from a drawable's texture.
     * The caller is responsible for ensuring this drawable's inverse matrix & its skin's silhouette are up-to-date.
     * @see updateCPURenderAttributes
     * @param {twgl.v3} vec The scratch space [x,y] vector
     * @param {Drawable} drawable The drawable to sample the texture from
     * @param {Uint8ClampedArray} dst The "color4b" representation of the texture at point.
     * @param {number} [effectMask] A bitmask for which effects to use. Optional.
     * @returns {Uint8ClampedArray} The dst object filled with the color4b
     */
    static sampleColor4b (vec, drawable, dst, effectMask) {
        const localPosition = getLocalPosition(drawable, vec);
        if (!localPosition || localPosition[0] < 0 || localPosition[1] < 0 ||
            localPosition[0] > 1 || localPosition[1] > 1) {
            dst[0] = 0;
            dst[1] = 0;
            dst[2] = 0;
            dst[3] = 0;
            return dst;
        }

        // Shared costume/mask textures use the same texel rule in both samplers.
        // Preserve the historical color-sensing rule for other sprites.
        const textColor = drawable.skin === drawable.maskSkin ?
            drawable.skin._silhouette.colorAtNearestTexel(localPosition, dst) :
            drawable.skin._silhouette.colorAtNearest(localPosition, dst);

        if (drawable.enabledEffects !== 0) EffectTransform.transformColor(drawable, textColor, effectMask);
        for (let i = 0; i < 4; i++) textColor[i] *= localPosition[2];
        return textColor;
    }
}

module.exports = Drawable;
