// MuTracer Web Viewer bindings for NVIDIA USD BRep (SMLib + SM_API).
// See ../THIRD_PARTY_NOTICES.md. Rebuild with bash viewer/usd-brep/build.sh.
#include "StdAfx.h"
#include <SmApiGeneral.h>
#include <SmApiSurfaces.h>
#include <SmApiBrep.h>
#include <SmBrep.h>
#include <SmFace.h>
#include <SmSurface.h>
#include <SmBSplineSurface.h>
#include <SmPoly.h>
#include <emscripten.h>
#include <vector>
#define API extern "C" EMSCRIPTEN_KEEPALIVE
static double points[3*16384];
static std::vector<double> out;
static SmBrep* b=nullptr;
static SmSurface* s=nullptr;
API double* controls(){return points;}
API double* result(){return out.data();}
API int create(int nu,int nv){
 if(nu*nv>16384)return -1;
 if(!b)SmApiCreateContext();
 delete b;
 b=new (*SmApiGetOrCreateContext()) SmBrep();
 SmTArray<SmPoint3d> cp;
 for(int i=0;i<3*nu*nv;i+=3)cp.Add(SmPoint3d(points[i],points[i+1],points[i+2]));
 s=nullptr;
 if(SmApiCreateSurface(cp,nu,nv,s)!=SM_SUCCESS)return -2;
 return 1;
}
API int refineNet(int nu, int nv){
 auto* spline=static_cast<SmBSplineSurface*>(s);
 SmTArray<double> u,v;
 for(int i=0;i<nu;i++)u.Add(points[i]);
 for(int i=0;i<nv;i++)v.Add(points[i+nu]);
 if(spline->InsertKnots(SM_SP_U,u)!=SM_SUCCESS)return -1;
 if(spline->InsertKnots(SM_SP_V,v)!=SM_SUCCESS)return -2;
 const auto rows=spline->GetNumberControlPoints(SM_SP_U);
 const auto cols=spline->GetNumberControlPoints(SM_SP_V);
 out.resize(rows*cols*3);
 for(ULONG i=0;i<rows;i++)for(ULONG j=0;j<cols;j++){
   SmPoint3d p; double w;
   if(spline->GetControlPoint(SM_CP_NON_RATIONAL,i,j,p,w)!=SM_SUCCESS)return -3;
   auto offset=3*(i*cols+j);
   out[offset]=p.x;out[offset+1]=p.y;out[offset+2]=p.z;
 }
 return rows*cols;
}
API int updateNet(){
 auto* spline=static_cast<SmBSplineSurface*>(s);
 const auto rows=spline->GetNumberControlPoints(SM_SP_U);
 const auto cols=spline->GetNumberControlPoints(SM_SP_V);
 int changed=0;
 for(ULONG i=0;i<rows;i++)for(ULONG j=0;j<cols;j++){
   auto offset=3*(i*cols+j);
   SmPoint3d p; double w;
   if(spline->GetControlPoint(SM_CP_NON_RATIONAL,i,j,p,w)!=SM_SUCCESS)return -4;
   if(p.x==out[offset]&&p.y==out[offset+1]&&p.z==out[offset+2])continue;
   auto xyz=SmPoint3d(out[offset],out[offset+1],out[offset+2]);
   if(spline->SetControlPoint(SM_CP_NON_RATIONAL,i,j,xyz,1)!=SM_SUCCESS)return -5;
   changed++;
 }
 return changed;
}
API int bindFace(){
 SmFace* f=nullptr;
 if(b->CreateFaceFromSurface(s,s->GetNaturalUVDomain(),f)!=SM_SUCCESS)return -3;
 return 1;
}
API int sample(int nu,int nv){
 out.clear();
 for(int i=0;i<=nu;i++)for(int j=0;j<=nv;j++){
 SmVector3d a[4];
 if(s->EvaluateSimple(SmPoint2d(double(i)/nu,double(j)/nv),1,1,true,true,true,a)!=SM_SUCCESS)return -1;
 auto p=a[0],u=a[2],v=a[1];
 out.insert(out.end(),{p.x,p.y,p.z,u.y*v.z-u.z*v.y,u.z*v.x-u.x*v.z,u.x*v.y-u.y*v.x});
 }
 return out.size();
}
API int triangulate(double step){
 SmTessellationParams opts;opts.dMaxEdgeLength=step;opts.dChordHeightTol=.014;opts.dSurfaceAngleTolDeg=5;
 SmPolyBrep* mesh=nullptr;
 if(SmApiTessellate(b,mesh,opts)!=SM_SUCCESS)return -4;
 SmTArray<SmPolyFace*> faces;mesh->GetPolyFaces(faces);
 out.clear();
 for(int i=0;i<faces.GetSize();i++){
 SmTArray<SmPolyVertex*> vs;faces[i]->GetPolyVertices(vs);
 if(vs.GetSize()!=3)return -5;
 for(int j=0;j<3;j++){
 auto p=vs[j]->GetPoint();auto &ns=vs[j]->GetNormalsRef();if(!ns.GetSize())return -6;
 auto n=ns[0];out.insert(out.end(),{p.x,p.y,p.z,n.x,n.y,n.z});
 }}
 delete mesh;return out.size();
}
#include "skin.h"
#include "domain.h"
// Invert the skinned crown in plan view. The coarse UV search seeds Newton
// only; the ordinate returned to the adjacent panel is an evaluation of S.
API double crownHeight(double x,double z) {
 double best=1e10, u=0, v=0;
 for(int i=0;i<=16;i++)for(int j=0;j<=12;j++){
    double U=i/16.,V=j/24.;
    SmVector3d p[1];
    if(s->EvaluateSimple(SmPoint2d(U,V),0,0,true,true,true,p)!=SM_SUCCESS)continue;
    double d=(p[0].x-x)*(p[0].x-x)+(p[0].z-z)*(p[0].z-z);
    if(d<best){u=U;v=V;best=d;}
 }
 for(int k=0;k<18;k++){
    SmVector3d p[4];
    if(s->EvaluateSimple(SmPoint2d(u,v),1,1,true,true,true,p)!=SM_SUCCESS) break;
    double X=x-p[0].x, Z=z-p[0].z;
    if(X*X+Z*Z<1e-15) return p[0].y;
    const auto a=p[2], b=p[1];
    double det=a.x*b.z-b.x*a.z;
    if(std::abs(det)<1e-10)break;
    u=std::clamp(u+(X*b.z-Z*b.x)/det,0.,1.);
    v=std::clamp(v+(Z*a.x-X*a.z)/det,0.,1.);
 }
 return -INFINITY;
}
// Inspector only. Return actual control points after skin fitting and all
// knot insertions, before binding the face. Doesn't change any control.
API int poleGrid(){
 auto* spline=static_cast<SmBSplineSurface*>(s);
 auto rows=spline->GetNumberControlPoints(SM_SP_U),cols=spline->GetNumberControlPoints(SM_SP_V);
 out.resize(3*rows*cols);
 for(ULONG i=0;i<rows;i++)for(ULONG j=0;j<cols;j++){
   SmPoint3d q; double w;
   if(spline->GetControlPoint(SM_CP_NON_RATIONAL,i,j,q,w)!=SM_SUCCESS)return -1;
   auto k=3*(i*cols+j);
   out[k]=q.x;out[k+1]=q.y;out[k+2]=q.z;
 }
 return int(rows*65536+cols);
}

API double* jointData(){return jointReport.data();}
API int jointSize(){return jointReport.size();}
API double* stripData(){return stripPoles.data();}
API int stripSize(){return stripPoles.size();}
