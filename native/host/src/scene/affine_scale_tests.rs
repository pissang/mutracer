#[test]
fn invertibility_is_independent_of_uniform_units_and_rejects_degeneracy() {
    for scale in [0.00001, 0.0001, 0.001, 1., 1000., 1e10] {
        let matrix = glam::Mat4::from_scale_rotation_translation(
            glam::Vec3::splat(scale),
            glam::Quat::from_rotation_y(0.7),
            glam::Vec3::new(1., 2., 3.),
        );
        assert!(super::invertible_affine(&matrix.to_cols_array()), "{scale}");
    }
    for scale in [glam::Vec3::ZERO, glam::Vec3::new(1., 0., 1.)] {
        assert!(!super::invertible_affine(
            &glam::Mat4::from_scale(scale).to_cols_array()
        ));
    }
    let mut matrix = glam::Mat4::IDENTITY.to_cols_array();
    matrix[3] = 0.1;
    assert!(!super::invertible_affine(&matrix));
}
