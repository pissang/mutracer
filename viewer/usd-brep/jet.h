// Use the physical coordinates (t,h) as a common chart to compare the
// two B-spline faces even though their native UV coordinates differ.
struct Jet {
    double w,t,h,tt,th,hh;
    double first(double x,double y)const{return x*t+y*h;}
    double second(double x,double y)const{return x*x*tt+2*x*y*th+y*y*hh;}
};
std::vector<double> jointReport, stripPoles;
